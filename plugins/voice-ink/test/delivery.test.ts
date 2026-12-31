import { afterEach, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server";
import { engineConfigSchema, rpcContract, type PendingDictation } from "../contract";

const running: PendingDictation = {
  id: "recording", status: "running", createdAt: 123, durationSec: null,
  piecesDone: 1, piecesTotal: 3, text: "", error: null,
};
const done = { ...running, status: "done" as const, text: "all the words" };
const client = { experimental_caller: { kind: "client" } };
const registration = { clientId: "tab", composerKey: "chat" };

async function setup(overrides: Record<string, unknown> = {}) {
  vi.useFakeTimers();
  const publish = vi.fn();
  const call = vi.fn().mockResolvedValue({ items: [] });
  const register = vi.fn();
  const service = vi.fn();
  const background = vi.fn();
  const onChange = vi.fn();
  const readSettings = vi.fn();
  const cli = vi.fn();
  const dispose = vi.fn();
  await plugin({
    sdk: { hosts: { list: async () => [{ id: "host", status: "connected" }] } },
    hosts: { experimental_client: () => ({ call }) },
    experimental_aiServices: { register: service },
    settings: { define: (schema: Record<string, { default: unknown }>) => ({
      onChange,
      get: readSettings.mockImplementation(async () => ({
        ...Object.fromEntries(Object.entries(schema).map(([key, spec]) => [key, spec.default])),
        cpuCores: " AUTO ",
        ...overrides,
      })),
    }) },
    http: { route: vi.fn() }, background: { service: background }, cli: { register: cli },
    log: { info: vi.fn(), warn: vi.fn() },
    rpc: { register }, realtime: { publish }, onDispose: dispose,
  } as unknown as BbPluginApi);
  const rpc = register.mock.calls.find(([contract]) => contract === rpcContract)![1];
  const transcribe = () => service.mock.calls[0][0].transcribe(new Blob(["audio"]), { hint: null });
  const configure = background.mock.calls.find(([name]) => name === "configure")![1];
  return {
    call, publish, rpc, transcribe, status: service.mock.calls[0][0].status,
    cli: cli.mock.calls[0][0].run, dispose: dispose.mock.calls[0][0],
    start: () => configure.start(new AbortController().signal), change: onChange.mock.calls[0][0], readSettings,
  };
}

afterEach(() => { vi.useRealTimers(); });

it("configures recognition on demand by default and preloads only when enabled", async () => {
  const settings = { warmOnStart: false, idleMinutes: "invalid" };
  const { call, start, change, readSettings } = await setup(settings);
  await start();
  expect(readSettings).toHaveBeenCalledOnce();
  expect(call).toHaveBeenCalledExactlyOnceWith("voice.configure", {
    config: expect.objectContaining({ warmOnStart: false, idleUnloadMs: 300_000 }),
  }, { hostId: "host" });
  const legacy = { ...call.mock.calls[0][1].config, idleUnloadMs: 0 };
  delete legacy.warmOnStart;
  expect(engineConfigSchema.parse(legacy)).toEqual({ ...legacy, warmOnStart: false });
  settings.warmOnStart = true;
  settings.idleMinutes = "0";
  change();
  await vi.advanceTimersByTimeAsync(0);
  expect(readSettings).toHaveBeenCalledTimes(2);
  expect(call.mock.calls[1][1].config).toMatchObject({ warmOnStart: true, idleUnloadMs: 0 });
  expect(call).toHaveBeenLastCalledWith("voice.status", { warmUp: true }, { hostId: "host", timeoutMs: 180_000 });
});

it.each(["whisper.cpp", "tinyasr"])("requests missing %s files at startup without starting recognition", async (engine) => {
  const { call, start, status } = await setup({ engine });
  call.mockResolvedValueOnce({ assetsReady: false });
  await start();
  expect(call.mock.calls[0][1].config).toMatchObject({ warmOnStart: false, idleUnloadMs: 300_000 });
  expect(call).toHaveBeenLastCalledWith("voice.status", { warmUp: false, ensureFiles: true },
    { hostId: "host", timeoutMs: 5_000 });
  call.mockClear().mockResolvedValueOnce({ assetsReady: true });
  await start();
  expect(call).toHaveBeenCalledOnce();
  call.mockResolvedValueOnce({ assetsReady: false, message: "downloading" });
  expect(await status()).toEqual({ ready: false, message: "downloading" });
  expect(call).toHaveBeenLastCalledWith("voice.status", { warmUp: false, ensureFiles: true },
    { hostId: "host", timeoutMs: 5_000 });
});

it("maps all tinyasr download settings and disables only the optional models with blank URLs", async () => {
  const settings: Record<string, unknown> = {
    engine: "tinyasr", onlineServices: false, cleanup: "groq", downloadHeader: " Test: header ",
  };
  const expected: Record<string, unknown> = { authHeader: "Test: header" };
  const slots = ["wasm", "wasmFallback", "model", "vad", "para", "lid"];
  for (const [index, slot] of slots.entries()) {
    const key = "tinyAsr" + slot[0].toUpperCase() + slot.slice(1);
    const url = "https://example.org/" + slot;
    const sha256 = "abcdef"[index].repeat(64);
    settings[key + "Url"] = ` ${url} `;
    settings[key + "Sha256"] = ` ${sha256.toUpperCase()} `;
    expected[slot] = { url, sha256 };
  }
  const { call, start } = await setup(settings);
  call.mockResolvedValue({ assetsReady: true });
  const configure = async () => {
    await start();
    return engineConfigSchema.parse(call.mock.lastCall![1].config);
  };
  const config = await configure();
  expect(config).toMatchObject({ engine: "tinyasr", offline: true, polish: { provider: "off" } });
  expect(config.tinyAsr).toEqual(expected);
  settings.tinyAsrParaUrl = "  ";
  expect((await configure()).tinyAsr).toEqual({ ...expected, para: null });
  settings.tinyAsrLidUrl = "";
  expect((await configure()).tinyAsr).toEqual({ ...expected, para: null, lid: null });
});

it("reports tinyasr files in the CLI and keeps the Whisper settings across engine changes", async () => {
  const settings = { engine: "tinyasr", model: "medium", downloadHeader: " Test: header " };
  const { call, cli, start } = await setup(settings);
  call.mockResolvedValue({
    engine: "tinyasr", model: "en-ru-uk", state: "ready", assetsReady: true, runtimePath: null, message: null,
  });
  for (const command of ["status", "warmup"]) {
    const { stdout } = await cli([command]);
    expect(stdout).toContain("engine: tinyasr");
    expect(stdout).toContain("model:  en-ru-uk");
    expect(stdout).toContain("files:  downloaded and checked");
    expect(stdout).not.toMatch(/python:|server:/);
  }
  const config = () => engineConfigSchema.parse(call.mock.calls.findLast(([name]) => name === "voice.configure")![1].config);
  expect(config()).toMatchObject({
    engine: "tinyasr", model: "medium", whisperCpp: null,
    tinyAsr: { authHeader: "Test: header", lid: { url: expect.stringMatching(/tinylid\.bin\.gz$/) } },
  });
  settings.engine = "whisper.cpp";
  await start();
  expect(config()).toMatchObject({ tinyAsr: null, whisperCpp: { authHeader: "Test: header" } });
  settings.engine = "faster-whisper";
  await start();
  expect(config()).toMatchObject({ engine: "faster-whisper", model: "medium", whisperCpp: null, tinyAsr: null });
});

it("retries a failed registration poll, skips an empty queue and polls again after a retry", async () => {
  const { call, rpc } = await setup();
  const register = (clientId: string) => rpc.dictation_register({ ...registration, clientId }, client);
  const polls = () => call.mock.calls.filter(([method]) => method === "voice.pending").length;
  call.mockRejectedValueOnce(new Error("host offline"));
  await register("first");
  expect(polls()).toBe(1);
  expect(await register("second")).toEqual({ items: [] });
  expect(polls()).toBe(2);
  expect(await register("third")).toEqual({ items: [] });
  expect(polls()).toBe(2);

  call.mockResolvedValueOnce({ ok: true, entryId: running.id });
  await rpc.history_retry({ id: running.id }, client);
  call.mockResolvedValueOnce({ items: [done] });
  expect(await register("fourth")).toEqual({ items: [done] });
  expect(polls()).toBe(3);

  // A later poll can still see an already claimed item on the host.
  await rpc.dictation_claim({ entryId: done.id, action: "insert" }, client);
  const next = { ...done, id: "next" };
  call.mockResolvedValueOnce({ ok: true, entryId: next.id });
  await rpc.history_retry({ id: next.id }, client);
  call.mockResolvedValueOnce({ items: [done, next] });
  expect(await register("fifth")).toEqual({ items: [next] });
});

it("repeats the first pending check when a history change invalidates its response", async () => {
  const { call, rpc } = await setup();
  let finish!: (value: unknown) => void;
  call.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const first = rpc.dictation_register(registration, client);
  await vi.advanceTimersByTimeAsync(0);
  expect(call.mock.calls[0][0]).toBe("voice.pending");
  call.mockResolvedValueOnce({ removed: true });
  await rpc.history_delete({ id: running.id }, client);
  finish({ items: [running] });
  expect(await first).toEqual({ items: [] });

  const other = { ...done, id: "other" };
  call.mockResolvedValueOnce({ items: [other] });
  expect(await rpc.dictation_register(registration, client)).toEqual({ items: [other] });
  expect(call.mock.calls.map(([method]) => method)).toEqual(["voice.pending", "voice.history.delete", "voice.pending"]);
});

it.each([true, false])("rechecks after a lost transcription reply only if handoff was allowed (%s)", async (allowHandoff) => {
  const { call, rpc, transcribe } = await setup();
  await rpc.dictation_register(registration, client);
  if (!allowHandoff) await rpc.dictation_unregister({ clientId: registration.clientId }, client);
  const failure = new Error("host disconnected");
  call.mockRejectedValueOnce(failure);
  await expect(transcribe()).rejects.toBe(failure);
  expect(call.mock.calls.at(-1)![1].allowHandoff).toBe(allowHandoff);
  call.mockClear().mockResolvedValueOnce({ items: [done] });
  expect(await rpc.dictation_register(registration, client)).toEqual({ items: allowHandoff ? [done] : [] });
  expect(call).toHaveBeenCalledTimes(allowHandoff ? 1 : 0);
});

it("expires stale tabs and keeps live tabs eligible without polling or publishing heartbeats", async () => {
  const { call, publish, rpc, transcribe } = await setup();
  const allowed = async () => {
    call.mockResolvedValueOnce({ ok: true, text: "fast" });
    await transcribe();
    return call.mock.calls.at(-1)![1].allowHandoff;
  };
  await rpc.dictation_register(registration, client);
  call.mockClear();
  publish.mockClear();
  for (let beat = 0; beat < 6; beat++) {
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await rpc.dictation_heartbeat({ clientId: registration.clientId }, client)).toEqual({ ok: true });
  }
  expect(call).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(await allowed()).toBe(true);
  await vi.advanceTimersByTimeAsync(149_999);
  expect(await allowed()).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(await allowed()).toBe(false);
  await rpc.dictation_heartbeat({ clientId: registration.clientId }, client);
  expect(await allowed()).toBe(true);
});

it("keeps the 64 most recently seen composers, including a refreshed older tab", async () => {
  const { call, rpc, transcribe } = await setup();
  const tab = (index: number) => ({ clientId: String(index) });
  for (let index = 0; index < 64; index++) {
    await rpc.dictation_heartbeat(tab(index), client);
    vi.advanceTimersByTime(1);
  }
  await rpc.dictation_heartbeat(tab(0), client);
  await rpc.dictation_register({ ...tab(64), composerKey: "chat" }, client);
  for (let index = 3; index <= 64; index++) await rpc.dictation_unregister(tab(index), client);
  await rpc.dictation_unregister(tab(0), client);
  call.mockResolvedValue({ ok: true, text: "fast" });
  await transcribe();
  expect(call.mock.calls.at(-1)![1].allowHandoff).toBe(true);
  await rpc.dictation_unregister(tab(2), client);
  await transcribe();
  expect(call.mock.calls.at(-1)![1].allowHandoff).toBe(false);
});

it("CLI forget removes one item by prefix, then clears the banner and stops polling", async () => {
  const { call, publish, rpc, cli } = await setup();
  const ready = { ...done, id: "another" };
  call.mockResolvedValueOnce({ items: [ready, running] });
  await rpc.dictation_register(registration, client);
  call.mockResolvedValueOnce({ entries: [ready, running] }).mockResolvedValueOnce({ removed: true });
  expect(await cli(["forget", "ano"])).toMatchObject({ exitCode: 0 });
  expect(call).toHaveBeenLastCalledWith("voice.history.delete", { id: ready.id }, { hostId: "host" });
  expect(publish).toHaveBeenLastCalledWith("dictation-state", { items: [running] });
  expect(vi.getTimerCount()).toBe(1);
  let finish!: (value: unknown) => void;
  call.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(1_500);
  call.mockResolvedValueOnce({ removed: 1 });
  expect(await cli(["forget", "--all"])).toMatchObject({ exitCode: 0 });
  finish({ items: [running] });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(publish).toHaveBeenLastCalledWith("dictation-state", { items: [] });
  expect(vi.getTimerCount()).toBe(0);
});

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
