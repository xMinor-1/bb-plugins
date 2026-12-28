import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TranscriptionResult } from "../contract";
import host from "../src/host";
import { failure, JobBoard } from "../src/jobs";
import { WhisperEngine } from "../src/whisper-engine";
import { TranscriptHistory } from "../src/history";

const handlers = host.handlers;
type Context = Parameters<typeof handlers["voice.pending"]>[1];
let context: Context;
let dir: string;
const recording = {
  audioBase64: Buffer.from("recording").toString("base64"),
  mimeType: "audio/wav", prompt: null, timeoutMs: 1_000, allowHandoff: true,
};
const done = { ok: true as const, text: "whole transcript", audioSec: 25, elapsedSec: 90 };
const pending = async () => (await handlers["voice.pending"]({}, context)).items;
const entries = async () => (await handlers["voice.history.list"]({ query: "", limit: 10, offset: 0 }, context)).entries;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "voice-handoff-"));
  context = {
    experimental_paths: { dataDir: dir, tempDir: dir },
    lifecycle: { signal: new AbortController().signal },
  } as Context;
});
afterEach(async () => {
  await host.dispose?.();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

function slowRecognition(prefix: string) {
  const board = new JobBoard();
  let finish!: (result: TranscriptionResult) => void;
  vi.spyOn(WhisperEngine.prototype, "transcribe").mockImplementation((args) =>
    board.transcribe(args, null, async (partial, progress) => {
      progress({ piecesDone: prefix ? 1 : 0, piecesTotal: 2, partialText: prefix });
      if (prefix) partial(prefix);
      return new Promise<TranscriptionResult>((resolve) => { finish = resolve; });
    }),
  );
  return () => finish(done);
}

it("hands off the whole recording, finishes in history and disappears after insertion", async () => {
  const finish = slowRecognition("");
  const result = await handlers["voice.transcribeRecording"](recording, context);
  expect(result).toMatchObject({ ok: true, handedOff: true, piecesDone: 0, piecesTotal: 2 });
  if (!result.ok || !result.handedOff) throw new Error("Missing handoff");
  const id = result.entryId;
  expect(await pending()).toMatchObject([{ id, status: "running", piecesTotal: 2 }]);
  finish();
  await vi.waitFor(async () => expect(await pending()).toMatchObject([{ id, status: "done", text: done.text }]));
  await handlers["voice.history.markDelivered"]({ id, chars: done.text.length }, context);
  expect(await pending()).toEqual([]);
  expect(await entries()).toMatchObject([{ id, deliveredChars: done.text.length }]);
});

it.each(["", "whole"])("keeps the existing timeout or partial response without a composer (%s)", async (prefix) => {
  const finish = slowRecognition(prefix);
  const result = await handlers["voice.transcribeRecording"]({ ...recording, allowHandoff: false }, context);
  expect(result).toMatchObject(prefix
    ? { ok: true, text: expect.stringContaining("whole\n\n[Voice Ink:") }
    : { ok: false, code: "timeout" });
  expect(await entries()).toMatchObject([{ status: "running" }]);
  expect(await pending()).toEqual([]);
  finish();
  await vi.waitFor(async () => expect(await entries()).toMatchObject([{ status: "done", text: done.text }]));
  expect(await pending()).toEqual([]);
});

it("keeps a recording out of the banner while still within the synchronous wait", async () => {
  let finish!: (value: TranscriptionResult) => void;
  const run = vi.spyOn(WhisperEngine.prototype, "transcribe").mockImplementation(() =>
    new Promise((resolve) => { finish = resolve; }),
  );
  const work = handlers["voice.transcribeRecording"](recording, context);
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(await entries()).toMatchObject([{ status: "running" }]);
  expect(await pending()).toEqual([]);
  finish(done);
  expect(await work).toEqual({ ok: true, text: done.text });
  expect(await pending()).toEqual([]);
});

it("leaves interrupted recordings in history without reactivating them after restart", async () => {
  const archive = new TranscriptHistory(dir);
  const id = await archive.begin({
    audio: Buffer.from("interrupted"), mimeType: "audio/wav", source: "voice", model: "test",
  });
  expect(await entries()).toMatchObject([{ id, status: "running" }]);
  expect(await pending()).toEqual([]);
});

it("never offers a synchronous result twice", async () => {
  vi.spyOn(WhisperEngine.prototype, "transcribe").mockImplementation(async (args) => {
    args.onSettled?.(done);
    return done;
  });
  expect(await handlers["voice.transcribeRecording"](recording, context)).toEqual({ ok: true, text: done.text });
  expect(await pending()).toEqual([]);
  expect(await entries()).toMatchObject([{ text: done.text, deliveredChars: done.text.length }]);
});

it("dismisses a failure, then retries the same saved audio even after 30 minutes", async () => {
  const run = vi.spyOn(WhisperEngine.prototype, "transcribe").mockResolvedValueOnce(failure("request_failed", "failed"));
  await handlers["voice.transcribeRecording"](recording, context);
  const [{ id, createdAt }] = await entries();
  expect(await pending()).toEqual([]);
  run.mockResolvedValueOnce(failure("request_failed", "retry failed"));
  expect(await handlers["voice.history.retry"]({ id }, context)).toEqual({ ok: true, entryId: id });
  await vi.waitFor(async () => expect(await pending()).toMatchObject([{ id, status: "failed" }]));
  await handlers["voice.history.markDelivered"]({ id, chars: 0, dismiss: true }, context);
  expect(await pending()).toEqual([]);
  vi.spyOn(Date, "now").mockReturnValue(createdAt + 31 * 60_000);
  let finish!: (value: TranscriptionResult) => void;
  run.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  expect(await handlers["voice.history.retry"]({ id }, context)).toEqual({ ok: true, entryId: id });
  expect(run.mock.calls[2][0].audioBase64).toBe(recording.audioBase64);
  expect(await pending()).toMatchObject([{ id, status: "running", text: "", error: null }]);
  finish(done);
  await vi.waitFor(async () => expect(await pending()).toMatchObject([{ id, status: "done", text: done.text }]));
  const list = await entries();
  expect(list).toHaveLength(1);
  // A stale running snapshot for a settled retry has no live progress.
  vi.spyOn(TranscriptHistory.prototype, "list").mockResolvedValue({
    entries: [{ ...list[0], status: "running" }], total: 1,
  });
  await vi.waitFor(async () => expect(await pending()).toEqual([]));
});

it("archives both successful and failed streaming segments without adding them to the composer queue", async () => {
  vi.spyOn(WhisperEngine.prototype, "transcribe").mockResolvedValueOnce(done).mockResolvedValueOnce(failure("request_failed", "bad"));
  const segment = { audioBase64: recording.audioBase64, mimeType: recording.mimeType, language: null };
  expect(await handlers["voice.transcribeSegment"](segment, context)).toEqual(done);
  await handlers["voice.transcribeSegment"]({ ...segment, audioBase64: "YQ==" }, context);
  const list = await entries();
  const success = list.find((entry) => entry.status === "done")!;
  expect(success).toMatchObject({ source: "segment", text: done.text, deliveredChars: done.text.length });
  expect(await handlers["voice.history.audio"]({ id: success.id }, context)).toMatchObject({ audioBase64: recording.audioBase64 });
  expect(list.find((entry) => entry.status === "failed")).toMatchObject({ source: "segment", error: "bad" });
  expect(await pending()).toEqual([]);
});

it("disables handoff if saving the audio fails", async () => {
  vi.spyOn(TranscriptHistory.prototype, "begin").mockRejectedValue(new Error("disk full"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const run = vi.spyOn(WhisperEngine.prototype, "transcribe").mockResolvedValue(done);
  expect(await handlers["voice.transcribeRecording"](recording, context)).toMatchObject({ text: done.text });
  expect(run.mock.calls[0][0].preferHandoff).toBe(false);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
});
