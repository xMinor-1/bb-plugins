import { afterEach, expect, it, vi } from "vitest";
import { failure, JobBoard } from "../src/jobs";

const args = { audioBase64: "audio", mimeType: "audio/wav", language: null, prompt: null, timeoutMs: 1_000 };
const done = { ok: true as const, text: "full transcript", audioSec: 2, elapsedSec: 3 };
afterEach(() => { vi.useRealTimers(); });

it("starts fresh after failures, including thrown errors, and reuses a success", async () => {
  const board = new JobBoard();
  const run = vi.fn().mockResolvedValueOnce(failure("request_failed", "first"))
    .mockRejectedValueOnce(new Error("second")).mockResolvedValue(done);
  expect(await board.transcribe(args, null, run)).toMatchObject({ ok: false, message: "first" });
  expect(await board.transcribe(args, null, run)).toMatchObject({ ok: false, message: "second" });
  expect(await board.transcribe(args, null, run)).toEqual(done);
  expect(await board.transcribe(args, null, run)).toEqual(done);
  expect(run).toHaveBeenCalledTimes(3);
});

it("shares an in-flight job and settles the original caller once", async () => {
  const board = new JobBoard();
  const onSettled = vi.fn();
  const run = vi.fn().mockResolvedValue(done);
  const promises = [1, 2].map(() => board.transcribe({ ...args, onSettled }, null, run));
  expect(await Promise.all(promises)).toEqual([done, done]);
  expect(run).toHaveBeenCalledTimes(1);
  expect(onSettled).toHaveBeenCalledTimes(1);
});

it.each(["", "prefix"])("hands off even with partial text '%s' and settles later", async (partialText) => {
  vi.useFakeTimers();
  const board = new JobBoard();
  const onSettled = vi.fn();
  const onProgress = vi.fn();
  const progress = { piecesDone: partialText ? 1 : 0, piecesTotal: 2, partialText };
  const work = board.transcribe({ ...args, preferHandoff: true, onSettled, onProgress }, null, async (partial, report) => {
    report(progress);
    partial(partialText);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return done;
  });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await work).toMatchObject({ ok: false, code: "handed_off" });
  expect(onProgress).toHaveBeenCalledWith(progress);
  expect(onSettled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(onSettled).toHaveBeenCalledExactlyOnceWith(done);
});

it("runs a manual retry even after an empty success", async () => {
  const board = new JobBoard();
  await board.transcribe(args, null, async () => ({ ...done, text: "" }));
  expect(await board.transcribe({ ...args, retry: true }, null, async () => done)).toEqual(done);
});
