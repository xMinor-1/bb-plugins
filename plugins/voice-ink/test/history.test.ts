import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renameWithRetry, TranscriptHistory } from "../src/history";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "voice-history-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const locked = (code: string) => Object.assign(new Error("locked"), { code });
const recording = { audio: Buffer.from("data"), mimeType: "audio/wav", source: "voice" as const, model: "test" };

it("retries temporary index locks before renaming", async () => {
  const scratch = join(dir, "scratch");
  const target = join(dir, "index");
  await writeFile(scratch, "original");
  const move = vi.fn(rename).mockRejectedValueOnce(locked("EPERM")).mockRejectedValueOnce(locked("EBUSY"));
  const sleep = vi.fn(async (_ms: number) => {});
  await renameWithRetry(scratch, target, "fallback", move, sleep);
  expect(sleep.mock.calls.flat()).toEqual([30, 60]);
  expect(await readFile(target, "utf8")).toBe("original");
});

it("falls back to a direct write and removes scratch after six retries", async () => {
  const scratch = join(dir, "scratch");
  const target = join(dir, "index");
  await writeFile(scratch, "original");
  const sleep = vi.fn(async (_ms: number) => {});
  const move = vi.fn().mockRejectedValue(locked("EACCES"));
  await renameWithRetry(scratch, target, "fallback", move, sleep);
  expect(move).toHaveBeenCalledTimes(7);
  expect(sleep.mock.calls.flat()).toEqual([30, 60, 120, 240, 480, 960]);
  expect(await readFile(target, "utf8")).toBe("fallback");
  await expect(readFile(scratch)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["ENOSPC", "EXDEV", "EISDIR"])("cleans up scratch and rethrows %s without replacing the index", async (code) => {
  const scratch = join(dir, "scratch");
  const target = join(dir, "index");
  await writeFile(scratch, "new");
  await writeFile(target, "previous");
  const error = locked(code);
  const move = vi.fn().mockRejectedValue(error);
  await expect(renameWithRetry(scratch, target, "fallback", move)).rejects.toBe(error);
  expect(move).toHaveBeenCalledOnce();
  await expect(readFile(scratch)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(target, "utf8")).toBe("previous");
});

it("files concurrent submissions of the same recording once", async () => {
  const archive = new TranscriptHistory(dir);
  const ids = await Promise.all([archive.begin(recording), archive.begin(recording)]);
  expect(ids[0]).toBe(ids[1]);
  expect((await archive.list({ query: "", offset: 0, limit: 10 })).total).toBe(1);
});

it("reopens the same audio and resets the previous attempt", async () => {
  const archive = new TranscriptHistory(dir);
  const id = (await archive.begin(recording))!;
  await archive.fail(id, "failed");
  await archive.markDelivered(id, 4);
  expect(await archive.reopen(id)).toMatchObject({ id, status: "running", text: "", error: null, deliveredChars: null });
  expect((await archive.readAudio(id))?.bytes).toEqual(recording.audio);
  expect(await archive.reopen("missing")).toBeNull();
  await archive.markDelivered(id, 2);
  await archive.complete(id, { text: "longer", durationSec: 1, elapsedSec: 1 });
  expect((await new TranscriptHistory(dir).get(id))?.deliveredChars).toBe(2);
});

it("keeps the audio and logs the failed index write", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const target = join(dir, "history", "index.json");
  await mkdir(target, { recursive: true });
  const archive = new TranscriptHistory(dir);
  const id = (await archive.begin(recording))!;
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not index"));
  expect((await archive.readAudio(id))?.bytes).toEqual(recording.audio);
  await rm(target, { recursive: true });
  await archive.complete(id, { text: "saved", durationSec: 1, elapsedSec: 2 });
  expect((await new TranscriptHistory(dir).get(id))?.text).toBe("saved");
});
