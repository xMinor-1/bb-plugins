import { afterEach, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server";
import { rpcContract, type PendingDictation } from "../contract";

const running: PendingDictation = {
  id: "recording", status: "running", createdAt: 123, durationSec: null,
  piecesDone: 1, piecesTotal: 3, text: "", error: null,
};
const done = { ...running, status: "done" as const, text: "all the words" };
const client = { experimental_caller: { kind: "client" } };
const registration = { clientId: "tab", composerKey: "chat" };

async function setup() {
  vi.useFakeTimers();
  const publish = vi.fn();
  const call = vi.fn().mockResolvedValue({ items: [] });
  const register = vi.fn();
  const service = vi.fn();
  const dispose = vi.fn();
  await plugin({
    sdk: { hosts: { list: async () => [{ id: "host", status: "connected" }] } },
    hosts: { experimental_client: () => ({ call }) },
    experimental_aiServices: { register: service },
    settings: { define: (schema: Record<string, { default: unknown }>) => ({
      onChange: vi.fn(),
      get: async () => ({
        ...Object.fromEntries(Object.entries(schema).map(([key, spec]) => [key, spec.default])),
        cpuCores: " AUTO ",
      }),
    }) },
    http: { route: vi.fn() }, background: { service: vi.fn() }, cli: { register: vi.fn() },
    rpc: { register }, realtime: { publish }, onDispose: dispose,
  } as unknown as BbPluginApi);
  const rpc = register.mock.calls.find(([contract]) => contract === rpcContract)![1];
  const transcribe = () => service.mock.calls[0][0].transcribe(new Blob(["audio"]), { hint: null });
  return { call, publish, rpc, transcribe, dispose: dispose.mock.calls[0][0] };
}

afterEach(() => { vi.useRealTimers(); });

it("registers composers, hands off quietly, only publishes changes and allows a single insert", async () => {
  const { call, publish, rpc, transcribe } = await setup();
  call.mockResolvedValueOnce({ ok: true, text: "fast" });
  expect(await transcribe()).toBe("fast");
  expect(call.mock.calls[0][1].allowHandoff).toBe(false);
  await rpc.dictation_register(registration, client);
  await rpc.dictation_register(registration, client);
  expect(publish).toHaveBeenCalledTimes(1);
  call.mockResolvedValueOnce({ ok: true, handedOff: true, entryId: running.id, piecesDone: 1, piecesTotal: 3 });
  expect(await transcribe()).toBe("");
  expect(call).toHaveBeenLastCalledWith("voice.transcribeRecording",
    expect.objectContaining({ allowHandoff: true, timeoutMs: 67_500 }), expect.anything());
  expect(publish).toHaveBeenCalledTimes(2);
  const insert = () => rpc.dictation_claim({ entryId: running.id, action: "insert" }, client);
  expect(await insert()).toEqual({ claimed: false, text: null });
  call.mockResolvedValue({ items: [running] });
  await vi.advanceTimersByTimeAsync(4_500);
  expect(call).toHaveBeenLastCalledWith("voice.pending", {}, { hostId: "host", timeoutMs: 5_000 });
  expect(publish).toHaveBeenCalledTimes(3);
  call.mockResolvedValue({ items: [done] });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(publish).toHaveBeenLastCalledWith("dictation-state", { items: [done] });
  expect(vi.getTimerCount()).toBe(0);
  expect(await Promise.all([insert(), insert()])).toEqual([
    { claimed: true, text: done.text }, { claimed: false, text: null },
  ]);
  expect(call).toHaveBeenLastCalledWith("voice.history.markDelivered",
    { id: done.id, chars: done.text.length, dismiss: false }, { hostId: "host" });
  expect(await rpc.dictation_register(registration, client)).toEqual({ items: [] });
  await rpc.dictation_unregister({ clientId: "tab" }, client);
  call.mockResolvedValueOnce({ ok: true, text: "fast" });
  await transcribe();
  expect(call.mock.calls.at(-1)![1].allowHandoff).toBe(false);
});

it("dismisses a failure, reopens it, coalesces overlapping reads and stops on disposal", async () => {
  const { call, publish, rpc, dispose } = await setup();
  call.mockResolvedValueOnce({ items: [{ ...running, status: "failed" }] });
  await rpc.dictation_register(registration, client);
  expect(await rpc.dictation_claim({ entryId: running.id, action: "dismiss" }, client)).toEqual({ claimed: true, text: null });
  expect(call).toHaveBeenLastCalledWith("voice.history.markDelivered", { id: running.id, chars: 0, dismiss: true }, { hostId: "host" });
  call.mockResolvedValueOnce({ ok: true, entryId: running.id });
  await rpc.history_retry({ id: running.id }, client);
  expect(call).toHaveBeenLastCalledWith("voice.history.retry", { id: running.id }, { hostId: "host", timeoutMs: 10_000 });
  expect(publish).toHaveBeenLastCalledWith("dictation-state", { items: [expect.objectContaining({ status: "running" })] });
  let resolve!: (value: unknown) => void;
  call.mockClear().mockReturnValueOnce(new Promise((complete) => { resolve = complete; }));
  await vi.advanceTimersByTimeAsync(4_500);
  expect(call).toHaveBeenCalledTimes(1);
  dispose();
  resolve({ items: [running] });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(vi.getTimerCount()).toBe(0);
});

it("resolves auto on the host and grants streaming segments the full wait", async () => {
  const { call, rpc } = await setup();
  await rpc.status({ warmUp: false }, client);
  expect(call.mock.calls[0][1].config).toMatchObject({ threads: 0, parallel: 1 });
  const segment = { audioBase64: "YQ==", mimeType: "audio/wav", language: null };
  await rpc.transcribe_segment(segment, client);
  expect(call).toHaveBeenLastCalledWith("voice.transcribeSegment", segment, { hostId: "host", timeoutMs: 610_000 });
});
