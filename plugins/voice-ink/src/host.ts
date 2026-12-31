// The `bb.host` entry: it owns the recognition worker on the machine bb runs
// on, and answers both bb's own voice service (the built-in microphone button,
// relayed by the server's AI service) and the plugin's streaming methods (its
// own button).
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  engineConfigSchema,
  voiceHostContract,
  type EngineConfig,
  type EngineStatus,
  type HistoryEntry,
  type PendingDictation,
  type TranscriptionResult,
} from "../contract.js";
import type { TranscribeArgs } from "./jobs.js";
import { TranscriptHistory } from "./history.js";
import { polishTranscript } from "./polish.js";
import { QuickVoice } from "./quick-voice.js";
import { TinyAsrEngine } from "./tinyasr-engine.js";
import { WhisperCppEngine } from "./whisper-cpp-engine.js";
import { WhisperEngine } from "./whisper-engine.js";
import { WORKER_SOURCE } from "./worker-source.js";

/** A streamed segment is short, but a cold model still has to load first. */
const SEGMENT_TIMEOUT_MS = 600_000;
/**
 * Appended to a transcript bb only got part of. Without it the composer shows
 * a sentence that stops mid-thought and nothing says the rest exists.
 */
const PARTIAL_NOTE = "\n\n[Voice Ink: only part of this dictation fitted bb's wait — full transcript in Voice Ink → History]";
/** Polishing a transcript nobody is waiting for still must not run forever. */
const BACKGROUND_POLISH_MS = 120_000;
/** Leaves the caller room to hear our answer before its own deadline fires. */
const TIMEOUT_GRACE_MS = 500;

/**
 * What to run when nobody has configured anything yet — a worker the daemon
 * restarted answers with these rather than refusing the request.
 */
const DEFAULT_CONFIG: EngineConfig = {
  engine: "faster-whisper",
  whisperCpp: null,
  tinyAsr: null,
  offline: false,
  model: "small",
  computeType: "int8",
  threads: 2,
  batchSize: 1,
  language: null,
  vocabulary: null,
  pythonPath: null,
  idleUnloadMs: 5 * 60_000,
  warmOnStart: false,
  parallel: 1,
  history: { enabled: true, maxEntries: 200, maxAgeDays: 30 },
  punctuate: true,
  paragraphPauseSec: 1.2,
  polish: {
    provider: "off",
    apiKey: null,
    model: "",
    baseUrl: null,
    extraInstruction: null,
  },
};

interface HostPaths {
  readonly dataDir: string;
  readonly tempDir: string;
}

interface HostContext {
  readonly lifecycle: { readonly signal: AbortSignal };
  readonly experimental_paths: HostPaths;
  experimental_retainWorker(): { dispose(): Promise<void> };
}

type Engine = WhisperEngine | WhisperCppEngine | TinyAsrEngine;

let engine: Engine | null = null;
let preparing: Promise<Engine> | null = null;
let history: TranscriptHistory | null = null;
/**
 * Worker retention has to be requested from the call that is running now: a
 * lease taken through a finished call's context is rejected, and the engine
 * outlives any single call.
 */
let activeContext: HostContext | null = null;

function kindOf(running: Engine): EngineConfig["engine"] {
  if (running instanceof TinyAsrEngine) return "tinyasr";
  return running instanceof WhisperCppEngine ? "whisper.cpp" : "faster-whisper";
}

/**
 * The running engine, created on first use from the configuration mirrored on
 * disk. `desired` is a configuration about to be applied: when it names the
 * other engine, the running one is retired and replaced.
 */
async function engineFor(context: HostContext, desired?: EngineConfig): Promise<Engine> {
  activeContext = context;
  const fits = (running: Engine) => desired === undefined || kindOf(running) === desired.engine;
  if (preparing !== null) {
    const ready = await preparing;
    if (fits(ready)) return ready;
  }
  if (engine !== null) {
    if (fits(engine)) return engine;
    const retired = engine;
    engine = null;
    await retired.dispose();
  }

  preparing = (async () => {
    const { dataDir, tempDir } = context.experimental_paths;
    await mkdir(dataDir, { recursive: true });
    const config = desired ?? (await readStoredConfig(dataDir));
    const log = (message: string, fields?: Record<string, unknown>) => {
      console.log(`[voice-ink] ${message}${fields ? ` ${JSON.stringify(fields)}` : ""}`);
    };
    const retainWorker = () => (activeContext ?? context).experimental_retainWorker();
    let created: Engine;
    if (config.engine === "whisper.cpp") {
      created = new WhisperCppEngine({ dataDir, log, retainWorker });
    } else if (config.engine === "tinyasr") {
      created = new TinyAsrEngine({ dataDir, log, retainWorker });
    } else {
      // Rewritten every time the worker starts, so a plugin update always runs
      // its own Python and never a stale copy from an earlier install.
      const workerScript = join(dataDir, "worker.py");
      await writeFile(workerScript, WORKER_SOURCE, "utf8");
      created = new WhisperEngine({ dataDir, tempDir, workerScript, log, retainWorker });
    }
    context.lifecycle.signal.addEventListener(
      "abort",
      () => {
        void created.dispose();
        if (engine === created) engine = null;
      },
      { once: true },
    );
    // The daemon may retire this worker between phrases; the settings live in
    // the server, so they are mirrored here and reread on the way back up.
    await created.configure(config);
    historyFor(context).setPolicy(config.history);
    engine = created;
    return created;
  })().finally(() => {
    preparing = null;
  });

  return preparing;
}

let quickVoice: QuickVoice | null = null;

/** The resident quick-voice model, started on the first conversation. */
function quickVoiceFor(context: HostContext): QuickVoice {
  if (quickVoice === null) {
    const created = new QuickVoice(join(context.experimental_paths.dataDir, "quick-voice"), (message) =>
      console.log(`[voice-ink] ${message}`),
    );
    context.lifecycle.signal.addEventListener("abort", () => created.stop(), { once: true });
    quickVoice = created;
  }
  return quickVoice;
}

/** The dictation archive, opened against the same data directory as the engine. */
function historyFor(context: HostContext): TranscriptHistory {
  if (history === null) history = new TranscriptHistory(context.experimental_paths.dataDir);
  return history;
}

/**
 * Cleanup gets whatever is left of the caller's budget after recognition, minus
 * the grace the caller itself needs: an unpolished transcript beats a timeout.
 */
async function polish(
  text: string,
  config: EngineConfig,
  budgetMs: number,
): Promise<string> {
  if (budgetMs < 500) return text;
  return polishTranscript({
    text,
    config: { ...config.polish, vocabulary: config.vocabulary },
    timeoutMs: budgetMs,
    log: (message) => console.log(`[voice-ink] ${message}`),
  });
}

function configPath(dataDir: string): string {
  return join(dataDir, "config.json");
}

async function readStoredConfig(dataDir: string): Promise<EngineConfig> {
  try {
    const parsed = engineConfigSchema.safeParse(
      JSON.parse(await readFile(configPath(dataDir), "utf8")),
    );
    return parsed.success ? parsed.data : DEFAULT_CONFIG;
  } catch {
    return DEFAULT_CONFIG;
  }
}

const PENDING_WINDOW_MS = 30 * 60_000;
const activeProgress = new Map<string, { piecesDone: number; piecesTotal: number; startedAt: number }>();
const dismissedIds = new Set<string>();
const handedOffIds = new Set<string>();
const retriedAt = new Map<string, number>();

function logArchiveError(error: unknown): void {
  console.warn(`[voice-ink] history write failed: ${String(error)}`);
}

async function beginRecording(
  archive: TranscriptHistory,
  active: Engine,
  input: { audioBase64: string; mimeType: string },
  source: HistoryEntry["source"],
): Promise<string | null> {
  try {
    return await archive.begin({
      audio: Buffer.from(input.audioBase64, "base64"),
      mimeType: input.mimeType,
      model: active.status().model ?? DEFAULT_CONFIG.model,
      source,
    });
  } catch (error) {
    logArchiveError(error);
    return null;
  }
}

/** A caller and the eventual job share a single polish and archive write. */
async function recognize(
  active: Engine,
  archive: TranscriptHistory,
  id: string | null,
  args: TranscribeArgs,
  mode: "voice" | "segment" | "retry",
): Promise<TranscriptionResult> {
  const startedAt = Date.now();
  const deadline = startedAt + args.timeoutMs;
  const config = active.currentConfig();
  const progress = (id === null ? undefined : activeProgress.get(id)) ??
    { piecesDone: 0, piecesTotal: 0, startedAt };
  if (id !== null && mode !== "segment") activeProgress.set(id, progress);

  async function finish(result: TranscriptionResult, background: boolean): Promise<TranscriptionResult> {
    try {
      if (!result.ok) {
        await archive.fail(id, result.message).catch(logArchiveError);
        return result;
      }
      const budget = background ? BACKGROUND_POLISH_MS : mode === "segment" ? 30_000 : deadline - Date.now();
      const text = config === null ? result.text : await polish(result.text, config, budget);
      const write = archive.complete(id, {
        text, durationSec: result.audioSec, elapsedSec: result.elapsedSec,
        delivered: !background || (id !== null && dismissedIds.has(id)),
      }).catch(logArchiveError);
      // A Windows file lock must not consume the last seconds of bb's wait.
      if (background || mode !== "voice" || deadline - Date.now() > 2_000) await write;
      return { ...result, text };
    } finally {
      if (id !== null && activeProgress.get(id) === progress) activeProgress.delete(id);
    }
  }

  // onSettled can run before the caller resumes, or long after a timeout.
  // Cache hits and preflight failures return directly without a callback.
  let settled: TranscriptionResult | undefined;
  let waitingForFinish = false;
  const result = await active.transcribe({
    ...args,
    onProgress: ({ piecesDone, piecesTotal }) => {
      progress.piecesDone = piecesDone;
      progress.piecesTotal = piecesTotal;
    },
    onSettled: (final) => {
      if (waitingForFinish) void finish(final, true).catch(logArchiveError);
      else settled = final;
    },
  }).catch((error: unknown) => ({ ok: false as const, code: "service_unavailable", message: String(error) }));

  const continues = result.ok ? result.partial : result.code === "handed_off" || result.code === "timeout";
  if (!continues) return finish(result, mode === "retry");
  waitingForFinish = true;
  if (settled) void finish(settled, true).catch(logArchiveError);
  if (!result.ok) return result;
  const text = config === null ? result.text : await polish(result.text, config, deadline - Date.now());
  void archive.markDelivered(id, text.length).catch(logArchiveError);
  return { ...result, text };
}

async function pending(archive: TranscriptHistory): Promise<PendingDictation[]> {
  const { entries } = await archive.list({ query: "", offset: 0, limit: Number.MAX_SAFE_INTEGER });
  const cutoff = Date.now() - PENDING_WINDOW_MS;
  const items: PendingDictation[] = [];
  const recent = new Set<string>();
  for (const entry of entries) {
    const { id, status, durationSec, text, error, deliveredChars } = entry;
    const progress = activeProgress.get(id);
    const createdAt = retriedAt.get(id) ?? entry.createdAt;
    if (!progress && createdAt < cutoff) continue;
    recent.add(id);
    if (!handedOffIds.has(id) || dismissedIds.has(id)) continue;
    if (status === "running" && !progress) continue;
    if (status === "done" && (!text.trim() || (deliveredChars !== null && deliveredChars >= text.length))) continue;
    if (status === "failed" && deliveredChars !== null) continue;
    items.push({
      id, status, createdAt, durationSec, text, error,
      piecesDone: progress?.piecesDone ?? 0,
      piecesTotal: progress?.piecesTotal ?? 0,
    });
  }
  for (const id of dismissedIds) if (!recent.has(id)) dismissedIds.delete(id);
  for (const id of handedOffIds) if (!recent.has(id)) handedOffIds.delete(id);
  for (const id of retriedAt.keys()) if (!recent.has(id)) retriedAt.delete(id);
  return items;
}

export default experimental_defineHostEntry({
  contract: voiceHostContract,
  handlers: {
    "voice.transcribeRecording": async (input, context) => {
      const deadline = Date.now() + input.timeoutMs - TIMEOUT_GRACE_MS;
      const active = await engineFor(context as HostContext);
      const archive = historyFor(context as HostContext);
      const entryId = await beginRecording(archive, active, input, "voice");
      const result = await recognize(active, archive, entryId, {
        audioBase64: input.audioBase64,
        mimeType: input.mimeType,
        language: null,
        prompt: input.prompt,
        timeoutMs: Math.max(1_000, deadline - Date.now()),
        preferHandoff: input.allowHandoff === true && entryId !== null,
      }, "voice");
      if (!result.ok) {
        if (result.code !== "handed_off" || entryId === null) return result;
        dismissedIds.delete(entryId);
        handedOffIds.add(entryId);
        const progress = activeProgress.get(entryId);
        return {
          ok: true as const, handedOff: true as const, entryId,
          piecesDone: progress?.piecesDone ?? 0,
          piecesTotal: progress?.piecesTotal ?? 0,
        };
      }
      return { ok: true as const, text: result.partial ? result.text + PARTIAL_NOTE : result.text };
    },

    "voice.pending": async (_input, context) => ({
      items: await pending(historyFor(context as HostContext)),
    }),

    "voice.history.markDelivered": async ({ id, chars, dismiss }, context) => {
      const archive = historyFor(context as HostContext);
      const entry = await archive.get(id);
      if (entry !== null) {
        const delivered = dismiss ? Math.max(chars, entry.text.length) : chars;
        if (dismiss || entry.status === "failed" || delivered >= entry.text.length) {
          dismissedIds.add(id);
          handedOffIds.delete(id);
        }
        await archive.markDelivered(id, delivered);
      }
      return { ok: true as const };
    },

    "voice.history.retry": async ({ id }, context) => {
      const archive = historyFor(context as HostContext);
      const audio = await archive.readAudio(id);
      if (!audio) return { ok: false as const, message: "Audio recording is no longer available" };
      const active = await engineFor(context as HostContext);
      if (activeProgress.has(id)) return { ok: false as const, message: "Recording is already being transcribed" };
      const reopened = await archive.reopen(id);
      if (!reopened) return { ok: false as const, message: "Could not reopen history entry" };
      retriedAt.set(id, Date.now());
      handedOffIds.add(id);
      dismissedIds.delete(id);
      void recognize(active, archive, id, {
        audioBase64: audio.bytes.toString("base64"), mimeType: audio.mimeType,
        language: null, prompt: null, timeoutMs: SEGMENT_TIMEOUT_MS, retry: true, preferHandoff: true,
      }, "retry").catch(logArchiveError);
      return { ok: true as const, entryId: id };
    },

    "voice.quick": async ({ prompt, model, claudePath, timeoutMs }, context) =>
      quickVoiceFor(context as HostContext).reply(prompt, { model, claudePath, timeoutMs }),
    "voice.quick.warm": async ({ model, claudePath }, context) => ({
      ok: await quickVoiceFor(context as HostContext).warm(model, claudePath),
    }),

    "voice.configure": async ({ config }, context): Promise<EngineStatus> => {
      const active = await engineFor(context as HostContext, config);
      const status = await active.configure(config);
      historyFor(context as HostContext).setPolicy(config.history);
      // Owner-only: the mirror holds the cleanup key and the download header.
      const mirror = configPath(context.experimental_paths.dataDir);
      await writeFile(mirror, JSON.stringify(config), { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") await chmod(mirror, 0o600).catch(() => {});
      return status;
    },

    "voice.status": async ({ warmUp, ensureFiles }, context): Promise<EngineStatus> => {
      const active = await engineFor(context as HostContext);
      if (warmUp) return active.warmUp();
      return ensureFiles === true && "ensureFiles" in active ? active.ensureFiles() : active.status();
    },

    "voice.last": async (_input, context): Promise<{ text: string | null }> => {
      // History first: it survives a restarted worker, the engine's copy does not.
      const stored = await historyFor(context as HostContext).latestText();
      if (stored !== null) return { text: stored };
      const active = await engineFor(context as HostContext);
      return { text: active.lastTranscript() };
    },

    "voice.history.list": async (input, context) =>
      historyFor(context as HostContext).list(input),

    "voice.history.get": async ({ id }, context): Promise<{ entry: HistoryEntry | null }> => ({
      entry: await historyFor(context as HostContext).get(id),
    }),

    "voice.history.audio": async ({ id }, context) => {
      const found = await historyFor(context as HostContext).readAudio(id);
      return found === null
        ? null
        : { mimeType: found.mimeType, audioBase64: found.bytes.toString("base64") };
    },

    "voice.history.delete": async ({ id }, context): Promise<{ removed: boolean }> => ({
      removed: await historyFor(context as HostContext).remove(id),
    }),

    "voice.history.clear": async (_input, context): Promise<{ removed: number }> => ({
      removed: await historyFor(context as HostContext).clear(),
    }),

    "voice.transcribeSegment": async (input, context): Promise<TranscriptionResult> => {
      const active = await engineFor(context as HostContext);
      const archive = historyFor(context as HostContext);
      const entryId = await beginRecording(archive, active, input, "segment");
      return recognize(active, archive, entryId, {
        audioBase64: input.audioBase64,
        mimeType: input.mimeType,
        language: input.language,
        prompt: null,
        timeoutMs: SEGMENT_TIMEOUT_MS,
      }, "segment");
    },
  },
  dispose: async () => {
    await engine?.dispose();
    engine = null;
    history = null;
    activeProgress.clear();
    dismissedIds.clear();
    retriedAt.clear();
    handedOffIds.clear();
  },
});
