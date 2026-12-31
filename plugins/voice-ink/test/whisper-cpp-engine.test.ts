// The whisper.cpp engine end to end, with a stand-in for whisper-server: the
// program and model come from a registry, the server starts on its own port,
// a long dictation goes in as pieces and comes back as paragraphs.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineConfig } from "../contract";
import { encodeWav16, SAMPLE_RATE } from "../src/audio";
import { platformKey, promptFor, WhisperCppEngine } from "../src/whisper-cpp-engine";
import { startDownloadServer, TOKEN, TOKEN_HEADER, type DownloadServer } from "./download-server";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Answers like whisper-server: /health, and /inference with verbose_json —
 * a piece says how long it was and what came with it, in two segments split
 * mid-word, as whisper.cpp does.
 */
const FAKE_SERVER = `
import { createServer } from "node:http";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
// A server that ignores SIGTERM, so stopping it has to come to SIGKILL.
process.on("SIGTERM", () => {});
writeFileSync(join(dirname(process.argv[1]), "server.pid"), String(process.pid));
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const model = args[args.indexOf("-m") + 1];
createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200).end('{"status":"ok"}'); return; }
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const text = body.toString("latin1");
    const field = (name) => { const m = new RegExp('name="' + name + '"\\\\r\\\\n\\\\r\\\\n([^\\\\r]*)').exec(text); return m ? m[1] : null; };
    if (field("temperature") !== "0.2" || field("temperature_inc") !== "0" || field("best_of") !== "1") {
      res.writeHead(400).end("incorrect decoding settings"); return;
    }
    const drop = join(dirname(process.argv[1]), "drop");
    if (existsSync(drop)) {
      renameSync(drop, drop + ".done");
      req.socket.destroy();
      process.exit(1);
    }
    writeFileSync(join(dirname(process.argv[1]), "threads"), args[args.indexOf("-t") + 1]);
    const riff = body.indexOf("RIFF");
    const dataSize = body.readUInt32LE(riff + 40);
    const seconds = (dataSize / 2 / 16000).toFixed(1);
    const said = "piece " + seconds + "s lang=" + field("language") + " prompt=" + (field("prompt") ? "yes" : "no") + " model=" + model.split(/[\\\\/]/).pop();
    res.writeHead(200, { "content-type": "application/json" });
    const segments = [{ text: " " + said.slice(0, 3), start: 0, end: 0.1 }, { text: said.slice(3), start: 0.1, end: Number(seconds) }];
    res.end(JSON.stringify({ text: said, segments }));
  });
}).listen(port, "127.0.0.1");
`;

function tone(seconds: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * SAMPLE_RATE));
  for (let index = 0; index < out.length; index++) out[index] = 0.3 * Math.sin((2 * Math.PI * 220 * index) / SAMPLE_RATE);
  return out;
}

function silence(seconds: number): Float32Array {
  return new Float32Array(Math.round(seconds * SAMPLE_RATE));
}

function concat(...parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const config = (whisperCpp: EngineConfig["whisperCpp"]): EngineConfig => ({
  engine: "whisper.cpp",
  whisperCpp,
  tinyAsr: null,
  offline: false,
  model: "small",
  computeType: "int8",
  threads: 2,
  parallel: 1,
  batchSize: 1,
  language: "ru",
  vocabulary: "Kubernetes",
  pythonPath: null,
  idleUnloadMs: 0,
  warmOnStart: false,
  history: { enabled: false, maxEntries: 0, maxAgeDays: 0 },
  punctuate: true,
  paragraphPauseSec: 1.2,
  polish: { provider: "off", apiKey: null, model: "", baseUrl: null, extraInstruction: null },
});

let server: DownloadServer | null = null;
let engine: WhisperCppEngine | null = null;
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await engine?.dispose();
  engine = null;
  await server?.close();
  server = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(process.platform === "win32")("whisper.cpp engine", () => {
  async function setupServer() {
    const launcher = `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake-server.mjs" "$@"\n`;
    const archive = Buffer.from(
      zipSync({
        "whisper-cpp/whisper-server": new TextEncoder().encode(launcher),
        "whisper-cpp/fake-server.mjs": new TextEncoder().encode(FAKE_SERVER),
      }),
    );
    const model = randomBytes(256 * 1024);
    server = await startDownloadServer({ "engine.zip": archive, "ggml-test.bin": model });
    const dataDir = mkdtempSync(join(tmpdir(), "voice-ink-engine-"));
    dirs.push(dataDir);
    const dispose = vi.fn(async () => {});
    engine = new WhisperCppEngine({ dataDir, log: () => {}, retainWorker: () => ({ dispose }) });
    const settings = config({
      model: { url: `${server.registry}ggml-test.bin`, sha256: sha(model), parts: [] },
      runtimes: { [platformKey()]: { url: `${server.registry}engine.zip`, sha256: sha(archive) } },
      authHeader: `${TOKEN_HEADER}: ${TOKEN}`,
    });
    return { engine, settings, dispose };
  }

  it("downloads its files, starts on demand and turns a long dictation into paragraphs", async () => {
    const { engine, settings, dispose } = await setupServer();
    await engine.configure({ ...settings, threads: 0 });
    expect(engine.status().assetsReady).toBe(false);

    // Nobody waits minutes for a download inside a dictation: it starts, and the caller hears why.
    const early = await engine.transcribe({
      audioBase64: encodeWav16(tone(1)).toString("base64"),
      mimeType: "audio/wav",
      language: null,
      prompt: null,
      timeoutMs: 5_000,
    });
    expect(early.ok).toBe(false);
    await waitFor(() => engine.status().assetsReady);
    expect(engine.status()).toMatchObject({ state: "idle", runtimePath: null, download: null });
    expect(dispose).toHaveBeenCalledOnce();

    const short = await engine.transcribe({
      audioBase64: readFileSync(join(__dirname, "fixtures", "tone.webm")).toString("base64"),
      mimeType: "audio/webm",
      language: null,
      prompt: null,
      timeoutMs: 10_000,
    });
    expect(short).toMatchObject({ ok: true, text: "piece 1.5s lang=ru prompt=yes model=ggml-test.bin" });
    const warm = engine.status();
    expect(warm.state).toBe("ready");
    expect(warm.runtimePath?.endsWith("whisper-server")).toBe(true);

    const runtime = dirname(warm.runtimePath!);
    const threads = Number(readFileSync(join(runtime, "threads"), "utf8"));
    expect(threads).toBeGreaterThanOrEqual(4);
    expect(threads).toBeLessThanOrEqual(8);
    const initialPid = readFileSync(join(runtime, "server.pid"), "utf8");
    // Crash during the first piece. Only a restarted process can answer.
    writeFileSync(join(runtime, "drop"), "");
    const progress: Array<{ piecesDone: number; piecesTotal: number; partialText: string }> = [];
    const partials: string[] = [];
    const long = concat(tone(18), silence(2), tone(18), silence(0.5), tone(10));
    const result = await engine.transcribe({
      audioBase64: encodeWav16(long).toString("base64"),
      mimeType: "audio/wav",
      language: null,
      prompt: null,
      timeoutMs: 20_000,
      onProgress: (value) => progress.push(value),
      onSettled: (settled) => partials.push(settled.ok ? "settled" : settled.message),
    });
    expect(result.ok).toBe(true);
    expect(readFileSync(join(runtime, "server.pid"), "utf8")).not.toBe(initialPid);
    expect(progress.map((p) => [p.piecesDone, p.piecesTotal])).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]]);
    expect(progress[0].partialText).toBe("");
    expect(progress.at(-1)?.partialText).toBe(result.ok && result.text);
    const paragraphs = result.ok ? result.text.split("\n\n") : [];
    // The two-second pause starts a paragraph; the half-second one does not.
    expect(paragraphs.length).toBe(2);
    expect(paragraphs[1]?.split("piece").length).toBe(3);
    await waitFor(() => partials.includes("settled"));

    // Stopping does not wait on a server that ignores SIGTERM.
    const pid = Number(readFileSync(join(runtime, "server.pid"), "utf8"));
    expect(alive(pid)).toBe(true);
    const request = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"));
    const timedOut = await engine.transcribe({
      audioBase64: encodeWav16(tone(2)).toString("base64"),
      mimeType: "audio/wav", language: null, prompt: null, timeoutMs: 10_000,
    });
    expect(timedOut).toMatchObject({ ok: false, message: expect.stringContaining("on one piece") });
    expect(request).toHaveBeenCalledOnce();
    await engine.dispose();
    expect(alive(pid)).toBe(false);
  }, 20_000);

  it("honors explicit warm-up after download and starts the idle timer only once ready", async () => {
    const { engine, settings, dispose } = await setupServer();
    await engine.configure(settings);
    const fetch = globalThis.fetch;
    let checkingHealth = false;
    let loading = true;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (loading && String(input).endsWith("/health")) {
        checkingHealth = true;
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      return fetch(input, init);
    });
    expect((await engine.warmUp()).assetsReady).toBe(false);
    await waitFor(() => checkingHealth);
    expect((await engine.configure({ ...settings, idleUnloadMs: 100 })).state).toBe("loading");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(engine.status().state).toBe("loading");
    expect(dispose).not.toHaveBeenCalled();

    loading = false;
    await waitFor(() => engine.status().state === "ready");
    const pid = Number(readFileSync(join(dirname(engine.status().runtimePath!), "server.pid"), "utf8"));
    await waitFor(() => engine.status().state === "idle");
    expect(dispose).toHaveBeenCalledOnce();
    await waitFor(() => !alive(pid));
  }, 20_000);

  it("uses the latest preload setting after download and updates the idle timer on a live server", async () => {
    const { engine, settings, dispose } = await setupServer();
    await engine.configure(settings);
    expect(engine.ensureFiles().assetsReady).toBe(false);
    const preload = { ...settings, warmOnStart: true };
    await engine.configure(preload);
    await waitFor(() => engine.status().state === "ready");
    const pid = Number(readFileSync(join(dirname(engine.status().runtimePath!), "server.pid"), "utf8"));
    expect(dispose).not.toHaveBeenCalled();

    const timed = { ...preload, idleUnloadMs: 50 };
    await engine.configure(timed);
    await engine.configure(preload);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(engine.status().state).toBe("ready");
    expect(alive(pid)).toBe(true);
    expect(dispose).not.toHaveBeenCalled();

    expect((await engine.configure(timed)).state).toBe("ready");
    await waitFor(() => engine.status().state === "idle");
    expect(dispose).toHaveBeenCalledOnce();
    await waitFor(() => !alive(pid));
  }, 20_000);

  it("fetches its files on bb's readiness poll, without a dictation or a warm-up", async () => {
    const model = randomBytes(64 * 1024);
    const archive = Buffer.from(zipSync({ "whisper-server": new TextEncoder().encode("#!/bin/sh\n") }));
    server = await startDownloadServer({ "engine.zip": archive, "m.bin": model });
    const dataDir = mkdtempSync(join(tmpdir(), "voice-ink-engine-"));
    dirs.push(dataDir);
    const dispose = vi.fn(async () => {});
    engine = new WhisperCppEngine({ dataDir, log: () => {}, retainWorker: () => ({ dispose }) });
    await engine.configure(
      config({
        model: { url: `${server.registry}m.bin`, sha256: sha(model), parts: [] },
        runtimes: { [platformKey()]: { url: `${server.registry}engine.zip`, sha256: sha(archive) } },
        authHeader: `${TOKEN_HEADER}: ${TOKEN}`,
      }),
    );
    expect(engine.ensureFiles().assetsReady).toBe(false);
    await waitFor(() => engine?.status().assetsReady === true);
    expect(engine.ensureFiles()).toMatchObject({ state: "idle", runtimePath: null });
    expect(dispose).toHaveBeenCalledOnce();
    expect(server.storageLog.length).toBe(2);
  });

  it("reports a missing program and clears the warm-up request before a later background download", async () => {
    const { engine, settings, dispose } = await setupServer();
    await engine.configure({ ...settings, whisperCpp: { ...settings.whisperCpp!, runtimes: {} } });
    await engine.warmUp();
    await waitFor(() => engine.status().state === "failed");
    expect(engine.status().message).toMatch(/no whisper\.cpp program is configured for this machine/);
    expect(server?.storageLog).toHaveLength(0);
    await engine.configure(settings);
    engine.ensureFiles();
    await waitFor(() => engine.status().assetsReady);
    expect(engine.status()).toMatchObject({ state: "idle", runtimePath: null });
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it("primes the model in the spoken language, as VoiceInk does", () => {
    expect(promptFor("ru", "Kubernetes, PostgreSQL")).toBe("Здравствуйте, как ваши дела? Приятно познакомиться. Kubernetes, PostgreSQL");
    expect(promptFor(null, null)).toBe("");
  });
});
