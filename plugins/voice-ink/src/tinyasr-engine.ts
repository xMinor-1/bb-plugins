import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { EngineConfig, EngineStatus, TinyAsrConfig, TranscriptionResult } from "../contract.js";
import { AssetError, AssetStore, type AssetProgress } from "./assets.js";
import { decodeToMono16k, SAMPLE_RATE } from "./audio.js";
import { failure, JobBoard, type TranscribeArgs, type TranscriptionProgress } from "./jobs.js";
import { TINYASR_WORKER_SOURCE } from "./tinyasr-worker-source.js";

export { joinTinyAsrWords } from "./tinyasr-worker-source.js";

interface WorkerLease {
  dispose(): Promise<void>;
}

export interface TinyAsrEngineOptions {
  dataDir: string;
  log(message: string, fields?: Record<string, unknown>): void;
  retainWorker(): WorkerLease;
}

const FILES = ["wasm", "wasmFallback", "model", "vad", "para", "lid"] as const;
type AssetKey = (typeof FILES)[number];
type Paths = Partial<Record<AssetKey, string>>;
type WorkerRequest =
  | { type: "load"; paths: Paths }
  | { type: "recognize"; pcm: Float32Array; context: string; language: string | null };
type WorkerReply =
  | { type: "ready"; variant: "relaxed" | "simd"; languages: string[] }
  | ({ type: "progress" } & TranscriptionProgress)
  | { type: "unsupported"; message: string }
  | { type: "result"; text: string };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class TinyAsrEngine {
  private config: EngineConfig | null = null;
  private readonly files: { key: AssetKey; store: AssetStore }[];
  private lifetime = new AbortController();
  private downloading: Promise<void> | null = null;
  private progress: AssetProgress | null = null;
  private warmAfterDownload = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private state: EngineStatus["state"] = "idle";
  private message: string | null = null;
  private lease: WorkerLease | null = null;
  private worker: Worker | null = null;
  private readonly board = new JobBoard();
  private queue: Promise<void> = Promise.resolve();
  private active = 0;
  private disposed = false;

  constructor(private readonly options: TinyAsrEngineOptions) {
    this.files = FILES.map((key) => ({ key, store: new AssetStore(join(options.dataDir, "tinyasr", key)) }));
  }

  currentConfig(): EngineConfig | null {
    return this.config;
  }

  lastTranscript(): string | null {
    return this.board.lastTranscript();
  }

  status(): EngineStatus {
    const assetsReady = this.presentAssets() !== null;
    const offline = this.config?.offline && !assetsReady && !this.disposed;
    const download = this.progress;
    let message = this.message;
    if (offline) message = "tinyasr files are missing and downloads are disabled in offline mode";
    if (download) {
      const percent = download.totalBytes ? Math.floor(100 * download.doneBytes / download.totalBytes) : null;
      message = `downloading ${download.label}${percent === null ? "" : `: ${percent}%`}`;
    }
    return {
      engine: "tinyasr",
      model: "en-ru-uk",
      pythonPath: null,
      runtimePath: null,
      state: offline ? "failed" : download ? "loading" : this.state,
      assetsReady,
      download,
      message,
    };
  }

  async configure(config: EngineConfig): Promise<EngineStatus> {
    const previous = this.config;
    this.config = config;
    const changed = JSON.stringify(previous?.tinyAsr) !== JSON.stringify(config.tinyAsr);
    if (previous && (previous.offline !== config.offline || changed)) {
      await this.reset();
    } else if (previous?.idleUnloadMs !== config.idleUnloadMs) {
      this.scheduleIdleUnload();
    }
    return this.status();
  }

  ensureFiles(): EngineStatus {
    if (!this.presentAssets()) this.startDownload(false);
    return this.status();
  }

  async warmUp(): Promise<EngineStatus> {
    if (!this.presentAssets()) {
      this.startDownload(true);
    } else if (!this.disposed && this.state === "ready") {
      this.scheduleIdleUnload();
    } else if (!this.disposed) {
      try {
        await this.enqueue(() => this.ensureStarted());
      } catch (error) {
        this.options.log("tinyasr warm-up failed", { message: messageOf(error) });
      }
    }
    return this.status();
  }

  async transcribe(args: TranscribeArgs): Promise<TranscriptionResult> {
    const config = this.config;
    if (!config || this.disposed) return failure("service_unavailable", "tinyasr is not configured");
    if (!args.audioBase64) return failure("request_failed", "audio is empty");
    const status = this.ensureFiles();
    if (!status.assetsReady) {
      return failure("service_unavailable", status.message ?? "tinyasr is not downloaded yet");
    }
    // Keep the host alive even if the caller hands this job off before it starts.
    this.retain();
    try {
      return await this.board.transcribe(args, config.language, (_, onProgress) =>
        this.enqueue(async () => {
          const started = performance.now();
          let pcm: Float32Array;
          try {
            pcm = await decodeToMono16k(Buffer.from(args.audioBase64, "base64"));
          } catch (error) {
            return failure("request_failed", messageOf(error));
          }
          const audioSec = pcm.length / SAMPLE_RATE;
          if (!pcm.length) return { ok: true, text: "", audioSec, elapsedSec: 0 };
          const worker = await this.ensureStarted();
          const context = [config.vocabulary?.trim(), args.prompt?.trim()].filter(Boolean).join(" ");
          const language = args.language ?? config.language;
          const reply = await this.request(worker, { type: "recognize", pcm, language, context }, onProgress);
          if (reply.type === "unsupported") return failure("request_failed", reply.message);
          if (reply.type !== "result") return failure("invalid_response", "Unexpected reply from tinyasr");
          return { ok: true, text: reply.text, audioSec, elapsedSec: (performance.now() - started) / 1000 };
        }),
      );
    } finally {
      await this.releaseIfIdle();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.reset();
  }

  // --- assets --------------------------------------------------------------

  private presentAssets(): Paths | null {
    const settings = this.config?.tinyAsr;
    if (!settings) return null;
    const paths: Paths = {};
    for (const { key, store } of this.files) {
      const spec = settings[key];
      if (!spec) continue;
      const path = store.presentFile(spec);
      if (!path) return null;
      paths[key] = path;
    }
    return paths;
  }

  private startDownload(warm: boolean): void {
    if (this.disposed || !this.config || this.config.offline) return;
    const settings = this.config.tinyAsr;
    if (!settings) {
      this.state = "failed";
      this.message = "tinyasr has no download settings";
      return;
    }
    if (warm) this.warmAfterDownload = true;
    if (this.downloading || (this.retryTimer && !warm)) return;
    this.clearRetry();
    this.retain();
    const { signal } = this.lifetime;
    this.downloading = this.download(settings, signal).then(() => {
      if (signal.aborted) return;
      if (!this.worker) this.state = "idle";
      this.message = null;
      const shouldWarm = this.warmAfterDownload || this.config?.warmOnStart;
      this.warmAfterDownload = false;
      if (shouldWarm) void this.warmUp();
    }, (error: unknown) => {
      if (signal.aborted) return;
      this.state = "failed";
      this.message = messageOf(error);
      this.options.log("tinyasr download failed", { message: this.message });
      const delay = error instanceof AssetError && error.permanent ? 600_000 : 60_000;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.ensureFiles();
      }, delay);
      this.retryTimer.unref?.();
    }).finally(() => {
      this.downloading = null;
      this.progress = null;
      return this.releaseIfIdle();
    });
  }

  private async download(settings: TinyAsrConfig, signal: AbortSignal): Promise<void> {
    for (const { key, store } of this.files) {
      signal.throwIfAborted();
      const spec = settings[key];
      if (!spec || store.presentFile(spec)) continue;
      const label = `tinyasr ${key}`;
      this.progress = { label, doneBytes: 0, totalBytes: null };
      await store.ensureFile(spec, label, {
        authHeader: settings.authHeader,
        signal,
        onProgress: (progress) => { this.progress = progress; },
      });
    }
    for (const { key, store } of this.files) {
      signal.throwIfAborted();
      const spec = settings[key];
      if (spec) await store.prune([spec.sha256]);
    }
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  // --- worker --------------------------------------------------------------

  private retain(): void {
    try {
      this.lease ??= this.options.retainWorker();
    } catch (error) {
      this.options.log("could not retain tinyasr worker", { message: messageOf(error) });
    }
  }

  private async releaseIfIdle(): Promise<void> {
    if (this.worker || this.active || this.downloading) return;
    const lease = this.lease;
    this.lease = null;
    await lease?.dispose().catch(() => {});
  }

  /** Only one file or load can own the worker's message stream at a time. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const { signal } = this.lifetime;
    this.retain();
    this.active++;
    this.clearIdle();
    const next = this.queue.then(() => {
      signal.throwIfAborted();
      return work();
    }).finally(() => {
      this.active--;
      this.scheduleIdleUnload();
      return this.releaseIfIdle();
    });
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  private async ensureStarted(): Promise<Worker> {
    this.lifetime.signal.throwIfAborted();
    if (this.worker) return this.worker;
    const paths = this.presentAssets();
    if (!paths) throw new Error("Missing tinyasr files");
    let worker: Worker;
    try {
      worker = new Worker(TINYASR_WORKER_SOURCE, { eval: true });
    } catch (error) {
      this.state = "failed";
      this.message = messageOf(error);
      throw error;
    }
    this.state = "loading";
    this.message = null;
    this.worker = worker;
    worker.once("error", (error) => {
      if (this.worker === worker) this.message = messageOf(error);
    });
    worker.once("exit", (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.state = "failed";
      this.message ??= `tinyasr worker exited with code ${code}`;
      this.clearIdle();
      void this.releaseIfIdle();
    });
    const reply = await this.request(worker, { type: "load", paths });
    this.lifetime.signal.throwIfAborted();
    if (reply.type !== "ready") throw new Error("Unexpected startup reply from tinyasr");
    this.state = "ready";
    this.options.log("tinyasr ready", { variant: reply.variant, languages: reply.languages });
    return worker;
  }

  private request(
    worker: Worker,
    request: WorkerRequest,
    progress?: (update: TranscriptionProgress) => void,
  ): Promise<WorkerReply> {
    return new Promise((resolve, reject) => {
      const exit = () => reject(new Error(this.message ?? "tinyasr worker stopped"));
      const receive = (reply: WorkerReply) => {
        if (reply.type === "progress") {
          const { piecesDone, piecesTotal, partialText } = reply;
          progress?.({ piecesDone, piecesTotal, partialText });
          return;
        }
        worker.off("exit", exit);
        worker.off("message", receive);
        resolve(reply);
      };
      worker.postMessage(request, request.type === "recognize" ? [request.pcm.buffer as ArrayBuffer] : []);
      worker.once("exit", exit);
      worker.on("message", receive);
    });
  }

  private scheduleIdleUnload(): void {
    this.clearIdle();
    const ms = this.config?.idleUnloadMs ?? 0;
    if (ms <= 0 || this.active || !this.worker || this.disposed) return;
    this.idleTimer = setTimeout(() => void this.stop(), ms);
    this.idleTimer.unref?.();
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private async stop(): Promise<void> {
    this.clearIdle();
    const worker = this.worker;
    this.worker = null;
    this.message = null;
    this.state = "idle";
    await worker?.terminate();
    await this.releaseIfIdle();
  }

  private async reset(): Promise<void> {
    this.lifetime.abort();
    this.clearRetry();
    this.warmAfterDownload = false;
    await Promise.all([this.stop(), this.downloading, this.queue]);
    if (!this.disposed) this.lifetime = new AbortController();
  }
}
