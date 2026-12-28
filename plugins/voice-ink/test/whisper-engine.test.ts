import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import type { EngineConfig } from "../contract";
import { WhisperEngine } from "../src/whisper-engine";

vi.mock("node:fs/promises", () => ({ mkdir: async () => {} }));
vi.mock("node:child_process", () => ({
  spawnSync: () => ({ status: 0 }),
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    queueMicrotask(() => child.stdout.write(JSON.stringify({ event: "ready" }) + "\n"));
    return child;
  },
}));

afterEach(() => {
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
    await engine.configure({ model: "test", threads: 2, parallel: 1, idleUnloadMs: 0 } as EngineConfig);
    expect((await engine.warmUp()).state).toBe("ready");
    if (platform === "win32") expect(priority).not.toHaveBeenCalled();
    else expect(priority).toHaveBeenCalledExactlyOnceWith(123, 10);
  } finally {
    await engine.dispose();
  }
});
