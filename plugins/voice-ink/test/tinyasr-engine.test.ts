import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engineConfigSchema, engineStatusSchema, type TinyAsrConfig } from "../contract";
import { encodeWav16 } from "../src/audio";
import { joinTinyAsrWords, TinyAsrEngine } from "../src/tinyasr-engine";
import { startDownloadServer, TOKEN, TOKEN_HEADER, type DownloadServer } from "./download-server";

// Run the actual inline worker without downloading the real models in CI.
// Stand in for the native exports and detach views on allocation and push.
vi.mock("../src/tinyasr-worker-source.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/tinyasr-worker-source")>();
  const stub = `
    const assert = require("node:assert/strict");
    const memory = new WebAssembly.Memory({ initial: 8 });
    const write = (ptr, text) => { Buffer.from(memory.buffer).write(text + "\\0", ptr); return ptr; };
    const read = (ptr) => {
      const buf = Buffer.from(memory.buffer);
      return buf.toString("utf8", ptr, buf.indexOf(0, ptr));
    };
    let next = 1024, batches = [], open = false;
    WebAssembly.Instance = class {
      exports = {
        memory,
        tinyasr_alloc(size) {
          memory.grow(1);
          const ptr = next;
          next += Math.ceil(size / 16) * 16;
          return ptr;
        },
        tinyasr_dealloc(ptr) { next = ptr; },
        tinyasr_load(ptr, len, vad, size) {
          assert.equal(Buffer.from(memory.buffer, ptr, len).toString(), "model");
          assert.equal(Buffer.from(memory.buffer, vad, size).toString(), "vad");
          return 1;
        },
        tinyasr_lang_count: () => 3,
        tinyasr_lang: (_, i) => write(32, ["en", "ru", "uk"][i]),
        tinyasr_file_new(_, lang, beam) {
          assert.equal(beam, 4);
          assert.equal(open, false);
          open = true;
          batches = [read(lang)];
          return 1;
        },
        tinyasr_file_set_context(_, ptr) { batches.push(read(ptr)); },
        tinyasr_file_push(_, ptr, count) {
          assert.equal(new Float32Array(memory.buffer, ptr, count)[0], 0);
          memory.grow(1);
          batches.push(String(count));
        },
        tinyasr_file_finish() { batches.push("done"); },
        tinyasr_file_next() {
          return batches.length ? write(64, JSON.stringify([{ text: batches.shift() }])) : 0;
        },
        tinyasr_file_free() { open = false; },
      };
    };
  `;
  return { ...original, TINYASR_WORKER_SOURCE: stub + original.TINYASR_WORKER_SOURCE };
});

const legacy = {
  engine: "faster-whisper", model: "medium", computeType: "int8", threads: 2, parallel: 1, batchSize: 1,
  language: null, vocabulary: "Name", pythonPath: null, idleUnloadMs: 0, punctuate: true, paragraphPauseSec: 1.2,
  polish: { provider: "off", apiKey: null, model: "", baseUrl: null, extraInstruction: null },
};

const files = {
  wasm: Buffer.from("unsupported"),
  wasmFallback: Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]), // Empty, valid WASM module.
  model: gzipSync("model"),
  vad: Buffer.from("vad"),
};

function settings(base: string, assets = files): TinyAsrConfig {
  const spec = (name: keyof typeof files) => ({
    url: base + name,
    sha256: createHash("sha256").update(assets[name]).digest("hex"),
  });
  return {
    wasm: spec("wasm"), wasmFallback: spec("wasmFallback"), model: spec("model"), vad: spec("vad"),
    para: null, lid: null, authHeader: TOKEN_HEADER + ": " + TOKEN,
  };
}

it("joins words, attached punctuation, lines and paragraphs across batch boundaries", () => {
  expect(joinTinyAsrWords([])).toBe("");
  expect(joinTinyAsrWords([
    { text: "  One" }, { text: "two" }, { text: ",", join: true }, { text: "three" },
    { text: "\n" }, { text: "Four" }, { text: "\n\n", join: true }, { text: "Five  " },
  ])).toBe("One two, three\nFour\n\nFive");
});

it("reads older config files and defaults the optional tinyasr models to null", () => {
  expect(engineConfigSchema.parse(legacy)).toMatchObject({ ...legacy, tinyAsr: null, offline: false });
  const tinyAsr = settings("https://example.org/");
  const config = { ...legacy, engine: "tinyasr", tinyAsr: { ...tinyAsr, lid: undefined, para: undefined } };
  expect(engineConfigSchema.parse(config)).toMatchObject({ tinyAsr, whisperCpp: null, model: legacy.model });
  expect(engineConfigSchema.safeParse({ ...config, tinyAsr: { ...tinyAsr, extra: true } }).success).toBe(false);
});

describe("tinyasr engine", () => {
  let server: DownloadServer;
  let engine: TinyAsrEngine;
  let dataDir: string;

  async function setup(assets = files) {
    server = await startDownloadServer(assets);
    dataDir = await mkdtemp(join(tmpdir(), "voice-tinyasr-"));
    const release = vi.fn(async () => {});
    const retainWorker = vi.fn(() => ({ dispose: release }));
    const log = vi.fn();
    engine = new TinyAsrEngine({ dataDir, log, retainWorker });
    const tinyAsr = settings(server.registry, assets);
    const config = engineConfigSchema.parse({ ...legacy, engine: "tinyasr", tinyAsr });
    return { tinyAsr, config, release, retainWorker, log };
  }

  afterEach(async () => {
    await engine?.dispose();
    await server?.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("downloads once, warms the fallback, processes quiet audio in order and releases the worker", async () => {
    const { config, retainWorker, release, log } = await setup();
    expect(await engine.configure(config)).toMatchObject({ state: "idle", assetsReady: false });
    expect(engineStatusSchema.parse(await engine.warmUp())).toMatchObject({
      engine: "tinyasr", model: "en-ru-uk", state: "loading", download: { label: "tinyasr wasm" },
    });
    engine.ensureFiles();
    await vi.waitFor(() => expect(engine.status()).toMatchObject({ state: "ready", download: null, assetsReady: true }));
    expect(server.storageLog.map((item) => item.name)).toEqual(Object.keys(files));
    expect(server.storageLog.every((item) => !item.leaked)).toBe(true);
    expect(log).toHaveBeenCalledWith("tinyasr ready", expect.objectContaining({ variant: "simd" }));
    const progress = vi.fn();
    const args = {
      audioBase64: encodeWav16(new Float32Array(80_003)).toString("base64"),
      language: null, prompt: "Hint", mimeType: "audio/wav", timeoutMs: 5_000,
    };
    const [auto, uk] = await Promise.all([
      engine.transcribe({ ...args, onProgress: progress }),
      engine.transcribe({ ...args, language: "uk" }),
    ]);
    expect(auto).toMatchObject({ ok: true, text: "ru Name Hint 80000 3 done" });
    expect(uk).toMatchObject({ ok: true, text: "uk Name Hint 80000 3 done" });
    expect(progress.mock.calls.map(([p]) => p)).toEqual([
      { piecesDone: 1, piecesTotal: 2, partialText: "ru Name Hint 80000" },
      { piecesDone: 2, piecesTotal: 2, partialText: "ru Name Hint 80000 3" },
    ]);
    expect(engine.lastTranscript()).toBe("uk Name Hint 80000 3 done");
    expect(retainWorker).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    await engine.dispose();
    expect(release).toHaveBeenCalledOnce();
    expect((await engine.warmUp()).state).toBe("idle");
    expect(retainWorker).toHaveBeenCalledOnce();
  });

  it("refuses a checksum mismatch, backs off and retries corrected settings immediately", async () => {
    const { config, tinyAsr } = await setup();
    const wasm = { ...tinyAsr.wasm, sha256: "0".repeat(64) };
    await engine.configure({ ...config, tinyAsr: { ...tinyAsr, wasm } });
    engine.ensureFiles();
    await vi.waitFor(() => expect(engine.status().state).toBe("failed"));
    expect(engine.ensureFiles()).toMatchObject({
      state: "failed", message: expect.stringContaining("SHA-256"), assetsReady: false, download: null,
    });
    expect(server.storageLog).toHaveLength(1);
    await engine.configure(config);
    engine.ensureFiles();
    await vi.waitFor(() => expect(engine.status()).toMatchObject({ assetsReady: true, state: "idle" }));
  });

  it("reports a worker startup error and releases its lease even when all files verified", async () => {
    const { config, tinyAsr, release } = await setup();
    await engine.configure({ ...config, tinyAsr: { ...tinyAsr, wasmFallback: tinyAsr.wasm } });
    await engine.warmUp();
    await vi.waitFor(() => expect(engine.status()).toMatchObject({
      state: "failed", message: expect.stringContaining("WebAssembly.Module"), assetsReady: true, download: null,
    }));
    expect(release).toHaveBeenCalledOnce();
    await engine.configure(config);
    await engine.warmUp();
    await vi.waitFor(() => expect(engine.status().state).toBe("ready"));
  });

  it("reports the gzip error when a verified model expands beyond 256 MiB", async () => {
    // Concatenate gzip members to avoid allocating the full model in the test process.
    const block = gzipSync(Buffer.alloc(1024 * 1024));
    const model = Buffer.concat([...Array(256).fill(block), gzipSync("x")]);
    const { config, release } = await setup({ ...files, model });
    await engine.configure(config);
    await engine.warmUp();
    await vi.waitFor(() => {
      expect(engine.status()).toMatchObject({
        state: "failed", assetsReady: true, message: expect.stringMatching(/larger than 268435456 bytes/),
      });
      expect(release).toHaveBeenCalledOnce();
    }, { timeout: 5000 });
  }, 10000);

  it("cancels a pending download on disposal without warming or retrying", async () => {
    const { config, retainWorker, release } = await setup();
    await engine.configure(config);
    expect((await engine.warmUp()).state).toBe("loading");
    await engine.dispose();
    expect(engine.ensureFiles()).toMatchObject({ state: "idle", download: null, assetsReady: false });
    expect(retainWorker).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("skips both optional downloads and uses Russian for auto when para and lid are null", async () => {
    const { config, tinyAsr } = await setup();
    await engine.configure({ ...config, tinyAsr: { ...tinyAsr, para: null, lid: null } });
    engine.ensureFiles();
    await vi.waitFor(() => expect(engine.status().assetsReady).toBe(true));
    expect(await engine.transcribe({
      audioBase64: encodeWav16(new Float32Array(16)).toString("base64"),
      language: null, prompt: null, mimeType: "audio/wav", timeoutMs: 5_000,
    })).toMatchObject({ ok: true, text: "ru Name 16 done" });
    expect(server.storageLog.map(({ name }) => name)).toEqual(["wasm", "wasmFallback", "model", "vad"]);
  });

  it("downloads configured files with online services off and reuses them after idle retirement without a server", async () => {
    const { config, release, retainWorker } = await setup();
    const offline = { ...config, offline: true };
    expect(await engine.configure(offline)).toMatchObject({ state: "idle", assetsReady: false });
    expect(await engine.warmUp()).toMatchObject({ state: "loading", assetsReady: false });
    await vi.waitFor(() => expect(engine.status().state).toBe("ready"));
    expect(server.storageLog.map(({ name }) => name)).toEqual(Object.keys(files));
    await server.close();
    expect((await engine.configure(config)).state).toBe("ready");
    expect((await engine.configure({ ...offline, idleUnloadMs: 10 })).state).toBe("ready");
    expect(release).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(engine.status()).toMatchObject({ state: "idle", assetsReady: true });
    await engine.configure(offline);
    expect((await engine.warmUp()).state).toBe("ready");
    expect(server.storageLog).toHaveLength(4);
    expect(retainWorker).toHaveBeenCalledTimes(2);
  });
});
