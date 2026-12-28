import { afterEach, expect, it, vi } from "vitest";
import { withTimeout } from "../hooks/useDictation";
import { startDictation } from "../lib/dictation";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("rejects immediately on RPC failure and cancels the timeout", async () => {
  vi.useFakeTimers();
  const error = new Error("offline");
  await expect(withTimeout(Promise.reject(error), 600_000, () => "")).rejects.toBe(error);
  expect(vi.getTimerCount()).toBe(0);
});

it("handles rejection after the timeout without an unhandled promise", async () => {
  vi.useFakeTimers();
  let reject!: (error: Error) => void;
  const work = new Promise<string>((_, fail) => { reject = fail; });
  const result = withTimeout(work, 1_000, () => "timeout");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await result).toBe("timeout");
  reject(new Error("late rejection"));
});

it("resumes capture and drains pending resampling in order when the track ends", async () => {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() });
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => stream } });
  const node = { connect: vi.fn(), disconnect: vi.fn() };
  const processor = { ...node, onaudioprocess: null as null | ((event: unknown) => void) };
  const resume = vi.fn(async () => {});
  vi.stubGlobal("AudioContext", class {
    sampleRate = 32_000;
    resume = resume;
    createMediaStreamSource = () => node;
    createScriptProcessor = () => processor;
    createGain = () => ({ ...node, gain: { value: 1 } });
    close = async () => {};
  });
  const render: Array<() => void> = [];
  vi.stubGlobal("OfflineAudioContext", class {
    createBufferSource = () => ({ ...node, start() {} });
    createBuffer = () => ({ copyToChannel() {} });
    startRendering = () => new Promise((resolve) => {
      render.push(() => resolve({ getChannelData: () => new Float32Array(10) }));
    });
  });
  const events: Array<string | number> = [];
  const session = await startDictation({
    onLevel() {}, onError: (message) => events.push(message),
    onSegment: ({ index }) => events.push(index), onTrackEnded: () => events.push("ended"),
  });
  expect(resume).toHaveBeenCalledOnce();
  const frame = { inputBuffer: { getChannelData: () => new Float32Array(32_000).fill(0.1) } };
  for (let second = 0; second < 29; second++) processor.onaudioprocess!(frame);
  track.dispatchEvent(new Event("ended"));
  const stopped = session.stop();
  await Promise.resolve();
  expect(render).toHaveLength(1);
  render[0]();
  await vi.waitFor(() => expect(render).toHaveLength(2));
  render[1]();
  expect(await stopped).toEqual({ segments: 2 });
  expect(events).toEqual([0, 1, "ended"]);
  expect(track.stop).toHaveBeenCalledOnce();
});
