import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import type { EngineConfig } from "../contract";
import { WhisperEngine } from "../src/whisper-engine";

const config = { model: "test", threads: 2, parallel: 1, idleUnloadMs: 0, warmOnStart: false } as EngineConfig;
const kill = vi.hoisted(() => vi.fn());
const signalReady = vi.hoisted(() => vi.fn((notify: () => void) => queueMicrotask(notify)));

vi.mock("node:fs/promises", () => ({ mkdir: async () => {} }));
vi.mock("node:child_process", () => ({
  spawnSync: () => ({ status: 0 }),
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill,
    });
    signalReady(() => child.stdout.write(JSON.stringify({ event: "ready" }) + "\n"));
    return child;
  },
}));

afterEach(() => {
  vi.useRealTimers();
  kill.mockClear();
  signalReady.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["win32", "linux"])("applies the Python worker priority policy on %s", async (platform) => {
  const priority = vi.spyOn(os, "setPriority").mockImplementation(() => {});
  vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
  const engine = new WhisperEngine({
    dataDir: ".", tempDir: ".", workerScript: "worker.py", log() {},
    retainWorker: () => ({ dispose: async () => {} }),
  });
  try {
    await engine.configure(config);
    expect((await engine.warmUp()).state).toBe("ready");
    if (platform === "win32") expect(priority).not.toHaveBeenCalled();
    else expect(priority).toHaveBeenCalledExactlyOnceWith(123, 10);
  } finally {
    await engine.dispose();
  }
});

it.each(["configure", "warmUp", "configure while loading"])("unloads the idle Python worker after %s without a transcription", async (source) => {
  vi.useFakeTimers();
  vi.spyOn(os, "setPriority").mockImplementation(() => {});
  const lease = { dispose: vi.fn(async () => {}) };
  const engine = new WhisperEngine({
    dataDir: ".", tempDir: ".", workerScript: "worker.py", log() {},
    retainWorker: () => lease,
  });
  const timed = { ...config, idleUnloadMs: 50 };
  try {
    await engine.configure(source === "warmUp" ? timed : config);
    if (source === "configure while loading") {
      let ready!: () => void;
      signalReady.mockImplementationOnce((notify) => { ready = notify; });
      const startup = engine.warmUp();
      await vi.advanceTimersByTimeAsync(0);
      expect(signalReady).toHaveBeenCalledOnce();
      expect((await engine.configure(timed)).state).toBe("loading");
      await vi.advanceTimersByTimeAsync(100);
      expect(engine.status().state).toBe("loading");
      expect(kill).not.toHaveBeenCalled();
      expect(lease.dispose).not.toHaveBeenCalled();
      ready();
      expect((await startup).state).toBe("ready");
    } else {
      expect((await engine.warmUp()).state).toBe("ready");
    }
    if (source === "configure") {
      await engine.configure(timed);
      await engine.configure(config);
      await vi.advanceTimersByTimeAsync(100);
      expect(engine.status().state).toBe("ready");
      await engine.configure(timed);
    }
    await vi.advanceTimersByTimeAsync(49);
    expect(kill).not.toHaveBeenCalled();
    expect(lease.dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(engine.status().state).toBe("idle");
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(lease.dispose).toHaveBeenCalledOnce();
  } finally {
    await engine.dispose();
  }
});
