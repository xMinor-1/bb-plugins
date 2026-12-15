import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { DECISION_WAIT_MS, waitForBuiltinDecision, type BuiltinState } from "../src/server/builtin";
import {
  cancelIfMovedOn,
  forgetRow,
  handleTurnFailed,
  loadPending,
  sweepFailedThreads,
  type FlowContext,
  type PendingRetry,
  type TurnFailedEvent,
} from "../src/server/retryFlow";
import { DEFAULT_SETTINGS, type LimitSettings } from "../src/shared/policy";

const NOW = Date.UTC(2026, 11, 10, 21, 46, 31);
const HOUR = 3_600_000;

interface Row {
  id: string;
  threadId: string;
  payload: { kind: "retry" | "inline"; reason?: string };
  sendAt: number | null;
  waitingOn?: { kind: string } | null;
}

/** A fixed clock and no randomness: the retry lands at the start of its window. */
function fakeClock(): void {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(Math, "random").mockReturnValue(0);
}

/** The reset time as the Coding Plan prints it: a wall clock in UTC+8. */
function zaiMessage(resetAtMs: number): { message: string; detail: string } {
  const wall = new Date(resetAtMs + 8 * HOUR);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const printed = `${wall.getUTCFullYear()}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())} ` +
    `${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}:${pad(wall.getUTCSeconds())}`;
  return {
    message: "Provider error",
    detail: `Internal error: Usage limit reached for 5 hour. Your limit will reset at ${printed}: {"service":"session","errorName":"APIError"}`,
  };
}

function fakeBb(options: {
  errors?: Record<string, unknown>;
  rows?: Row[];
  threads?: Array<Record<string, unknown>>;
  providerId?: string;
} = {}) {
  const rows = options.rows ?? [];
  const kv = new Map<string, unknown>();
  const calls = {
    retry: [] as Array<Record<string, unknown>>,
    delete: [] as Array<Record<string, unknown>>,
    rpc: 0,
    get: 0,
  };
  const bb = {
    pluginId: "usage-limit-retry",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    storage: {
      kv: {
        get: async <T>(key: string): Promise<T | undefined> => kv.get(key) as T | undefined,
        set: async (key: string, value: unknown): Promise<void> => {
          kv.set(key, value);
        },
        delete: async (key: string): Promise<void> => {
          kv.delete(key);
        },
        list: async (prefix = ""): Promise<string[]> =>
          [...kv.keys()].filter((key) => key.startsWith(prefix)),
      },
    },
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          calls.get += 1;
          return { id: threadId, providerId: options.providerId ?? "acp-opencode", status: "error" };
        },
        events: {
          list: async (args: { threadId: string; types: readonly string[] }) => {
            if (args.types.includes("provider/error")) {
              return options.errors?.[args.threadId] === undefined
                ? []
                : [{ type: "provider/error", data: options.errors[args.threadId] }];
            }
            return [{ type: "client/turn/requested", data: { requestId: `creq_${args.threadId}` } }];
          },
        },
        queue: {
          list: async ({ threadId }: { threadId: string }): Promise<Row[]> =>
            rows.filter((row) => row.threadId === threadId),
        },
        queuedMessages: {
          delete: async (args: { threadId: string; queuedMessageId: string }): Promise<void> => {
            calls.delete.push(args);
            const index = rows.findIndex((row) => row.id === args.queuedMessageId);
            if (index >= 0) rows.splice(index, 1);
          },
        },
        retry: async (args: { threadId: string; turnRequestId: string; sendAt: number; reason: string }) => {
          calls.retry.push(args);
          const row: Row = {
            id: `q${calls.retry.length}`,
            threadId: args.threadId,
            payload: { kind: "retry", reason: args.reason },
            sendAt: args.sendAt,
          };
          rows.push(row);
          return {
            ok: true as const,
            delivery: "queued" as const,
            queuedMessageId: row.id,
            sendAt: args.sendAt,
            waitingOn: { kind: "time" as const },
            turnRequestId: args.turnRequestId,
            attempt: 1,
          };
        },
        list: async (): Promise<Array<Record<string, unknown>>> => options.threads ?? [],
      },
      plugins: {
        experimental_discoverRpc: async (): Promise<Array<{ pluginId: string; method: string }>> => [
          { pluginId: "provider-retry", method: "decision.get" },
        ],
        callRpc: async (): Promise<unknown> => {
          calls.rpc += 1;
          return null;
        },
      },
    },
  };
  return { bb: bb as unknown as BbPluginApi, calls, kv, rows };
}

function context(
  bb: BbPluginApi,
  extra: { builtin?: BuiltinState; settings?: Partial<LimitSettings> } = {},
): { ctx: FlowContext; asked: () => number } {
  let askedCount = 0;
  const ctx: FlowContext = {
    bb,
    pending: new Map<string, PendingRetry>(),
    settings: () => ({ ...DEFAULT_SETTINGS, ...extra.settings }),
    builtin: async () => {
      askedCount += 1;
      return extra.builtin ?? { state: "unknown" };
    },
  };
  return { ctx, asked: () => askedCount };
}

function failed(threadId: string, attemptNumber = 1): TurnFailedEvent {
  return {
    threadId,
    requestId: `creq_${threadId}`,
    turnId: null,
    errorInfo: null,
    inputAccepted: true,
    rateLimits: null,
    attemptNumber,
  };
}

describe("a failed turn", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("queues the retry for the reset when the built-in Provider retry declined", async () => {
    fakeClock();
    const resetAtMs = NOW + 2 * HOUR;
    const { bb, calls, kv } = fakeBb({ errors: { t1: zaiMessage(resetAtMs) } });
    const { ctx } = context(bb, { builtin: { state: "decided", decision: { kind: "decline", reason: "not-retryable" } } });
    await handleTurnFailed(ctx, failed("t1"));
    expect(calls.retry).toHaveLength(1);
    const retry = calls.retry[0]!;
    expect(retry.threadId).toBe("t1");
    expect(retry.turnRequestId).toBe("creq_t1");
    expect(retry.sendAt).toBeGreaterThanOrEqual(resetAtMs + 30_000);
    expect(retry.sendAt).toBeLessThanOrEqual(resetAtMs + 30_000 + 120_000);
    expect(retry.reason).toBe("Usage limit: retry after the reset at 2026-12-10 23:46 UTC");
    expect(ctx.pending.get("t1")?.queuedMessageId).toBe("q1");
    expect((kv.get("pending:t1") as PendingRetry).requestId).toBe("creq_t1");
  });

  it("leaves the turn alone when the built-in queued its own retry", async () => {
    fakeClock();
    const { bb, calls } = fakeBb({ errors: { t1: zaiMessage(NOW + HOUR) } });
    const { ctx } = context(bb, {
      builtin: { state: "decided", decision: { kind: "retry", reason: "Rate limited", sendAt: NOW } },
    });
    await handleTurnFailed(ctx, failed("t1"));
    expect(calls.retry).toHaveLength(0);
    expect(ctx.pending.size).toBe(0);
  });

  it("does not ask the built-in about a failure that is not a limit", async () => {
    fakeClock();
    const { bb, calls } = fakeBb({
      errors: { t1: { message: "Provider error", detail: "context window exceeded" } },
    });
    const { ctx, asked } = context(bb);
    await handleTurnFailed(ctx, failed("t1"));
    expect(asked()).toBe(0);
    expect(calls.retry).toHaveLength(0);
  });

  it("steps aside when a retry row is already on the thread", async () => {
    fakeClock();
    const { bb, calls } = fakeBb({
      errors: { t1: zaiMessage(NOW + HOUR) },
      rows: [{ id: "other", threadId: "t1", payload: { kind: "retry" }, sendAt: NOW + 60_000 }],
    });
    const { ctx } = context(bb);
    await handleTurnFailed(ctx, failed("t1"));
    expect(calls.retry).toHaveLength(0);
  });

  it("is not stopped by a retry row that core already superseded", async () => {
    fakeClock();
    const resetAtMs = NOW + 2 * HOUR;
    const { bb, calls } = fakeBb({
      errors: { t1: zaiMessage(resetAtMs) },
      rows: [
        {
          id: "stale",
          threadId: "t1",
          payload: { kind: "retry" },
          sendAt: null,
          waitingOn: { kind: "superseded" },
        },
      ],
    });
    const { ctx } = context(bb);
    await handleTurnFailed(ctx, failed("t1"));
    expect(calls.retry).toHaveLength(1);
  });

  it("reads the classification of the event next to the words", async () => {
    fakeClock();
    const { bb, calls } = fakeBb({
      errors: { t1: { message: "Provider error", detail: "" } },
    });
    const { ctx } = context(bb);
    const event = { ...failed("t1"), errorInfo: { category: "rate-limit" as const, providerCode: null, httpStatusCode: 429 } };
    await handleTurnFailed(ctx, event);
    expect(calls.retry).toHaveLength(1);
    expect(calls.retry[0]!.sendAt).toBe(NOW + 60_000);
  });

  it("keeps a provider that is not in the list out of it", async () => {
    fakeClock();
    const { bb, calls } = fakeBb({ errors: { t1: zaiMessage(NOW + HOUR) }, providerId: "codex" });
    const { ctx } = context(bb, { settings: { providers: ["acp-opencode"] } });
    await handleTurnFailed(ctx, failed("t1"));
    expect(calls.retry).toHaveLength(0);
  });

  it("retries an acp-opencode concurrency limit 429 with short initial polling", async () => {
    fakeClock();
    const { bb, calls } = fakeBb({
      providerId: "acp-opencode",
      errors: {
        t1: {
          message: "Provider error",
          detail:
            'Internal error: Provider request failed with HTTP 429: {"detail":{"error":"ConcurrencyLimitModel","message":"Model concurrency limit reached"}}',
        },
      },
    });
    const { ctx } = context(bb, {
      builtin: { state: "decided", decision: { kind: "decline", reason: "not-retryable" } },
      settings: { initialPollMs: 30_000, pollMs: 180_000, maxAttempts: 8 },
    });
    await handleTurnFailed(ctx, failed("t1"));
    expect(calls.retry).toHaveLength(1);
    expect(calls.retry[0]).toMatchObject({
      threadId: "t1",
      turnRequestId: "creq_t1",
      sendAt: NOW + 30_000,
      reason: "Usage limit, no reset time given: next attempt in 30 sec",
    });
  });
});

describe("a thread that moves on", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function scheduled(): Promise<{ bb: BbPluginApi; ctx: FlowContext; calls: { delete: Array<Record<string, unknown>>; retry: Array<Record<string, unknown>> }; rows: Row[] }> {
    fakeClock();
    const world = fakeBb({ errors: { t1: zaiMessage(NOW + HOUR) } });
    const { ctx } = context(world.bb);
    await handleTurnFailed(ctx, failed("t1"));
    return { ...world, ctx };
  }

  it("cancels a waiting retry when another turn starts", async () => {
    const { bb, ctx, calls, rows } = await scheduled();
    await cancelIfMovedOn(ctx, "t1");
    expect(calls.delete).toEqual([{ threadId: "t1", queuedMessageId: "q1" }]);
    expect(rows).toHaveLength(0);
    expect(ctx.pending.size).toBe(0);
  });

  it("has nothing to cancel once core superseded the row", async () => {
    const { bb, ctx, calls, rows } = await scheduled();
    rows[0]!.sendAt = null;
    rows[0]!.waitingOn = { kind: "superseded" };
    await cancelIfMovedOn(ctx, "t1");
    expect(calls.delete).toHaveLength(0);
    expect(ctx.pending.size).toBe(0);
  });

  it("keeps a retry whose time has come", async () => {
    const { bb, ctx, calls, rows } = await scheduled();
    rows[0]!.sendAt = NOW + 500;
    await cancelIfMovedOn(ctx, "t1");
    expect(calls.delete).toHaveLength(0);
    expect(ctx.pending.size).toBe(1);
  });

  it("forgets a row that left the queue on its own", async () => {
    const { bb, ctx, calls, rows } = await scheduled();
    rows.length = 0;
    await cancelIfMovedOn(ctx, "t1");
    expect(calls.delete).toHaveLength(0);
    expect(ctx.pending.size).toBe(0);
  });

  it("forgets its row when it was dispatched or cancelled", async () => {
    const { bb, ctx } = await scheduled();
    await forgetRow(ctx, { id: "q1", threadId: "t1" } as never);
    expect(ctx.pending.size).toBe(0);
  });

  it("ignores the activity of threads it has nothing waiting for", async () => {
    const { bb, ctx, calls } = await scheduled();
    await cancelIfMovedOn(ctx, "t2");
    expect(calls.delete).toHaveLength(0);
    expect(ctx.pending.size).toBe(1);
  });

  it("remembers what was queued before a restart", async () => {
    const { bb, calls, rows } = await scheduled();
    const { ctx } = context(bb);
    await loadPending(ctx);
    expect(ctx.pending.get("t1")?.queuedMessageId).toBe("q1");
    await cancelIfMovedOn(ctx, "t1");
    expect(calls.delete).toHaveLength(1);
    expect(rows).toHaveLength(0);
  });
});

describe("a sweep", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function world(): ReturnType<typeof fakeBb> {
    return fakeBb({
      errors: {
        t1: zaiMessage(NOW - HOUR),
        t2: { message: "Provider error", detail: "Not logged in" },
      },
      threads: [
        { id: "t1", title: "On a limit", status: "error", archivedAt: null, deletedAt: null },
        { id: "t2", title: "Another failure", status: "error", archivedAt: null, deletedAt: null },
        { id: "t3", title: "Running", status: "active", archivedAt: null, deletedAt: null },
        { id: "t4", title: "Archived", status: "error", archivedAt: NOW, deletedAt: null },
      ],
    });
  }

  it("schedules nothing on a dry run", async () => {
    fakeClock();
    const { bb, calls } = world();
    const { ctx } = context(bb);
    const rows = await sweepFailedThreads(ctx, true);
    expect(rows.map((row) => [row.threadId, row.action])).toEqual([
      ["t1", "scheduled"],
      ["t2", "skipped"],
    ]);
    expect(calls.retry).toHaveLength(0);
  });

  it("sends a passed reset at once and leaves other failures alone", async () => {
    fakeClock();
    const { bb, calls } = world();
    const { ctx } = context(bb);
    const rows = await sweepFailedThreads(ctx, false);
    expect(rows[1]).toMatchObject({ threadId: "t2", action: "skipped", reason: "not a usage limit" });
    expect(calls.retry).toHaveLength(1);
    expect(calls.retry[0]).toMatchObject({ threadId: "t1", turnRequestId: "creq_t1" });
    expect(calls.retry[0]!.sendAt).toBeGreaterThanOrEqual(NOW + 30_000);
    expect(calls.retry[0]!.sendAt).toBeLessThanOrEqual(NOW + 30_000 + 120_000);
    expect(ctx.pending.get("t1")?.queuedMessageId).toBe("q1");
  });
});

describe("the built-in decision", () => {
  it("waits for the record of its own request", async () => {
    let answers = 0;
    const bb = {
      sdk: {
        plugins: {
          experimental_discoverRpc: async (): Promise<unknown[]> => [
            { pluginId: "provider-retry", method: "decision.get" },
          ],
          callRpc: async (): Promise<unknown> => {
            answers += 1;
            const requestId = answers < 3 ? "creq_old" : "creq_new";
            return { requestId, decision: { kind: "decline", reason: "not-retryable" } };
          },
        },
      },
    } as unknown as BbPluginApi;
    const state = await waitForBuiltinDecision(bb, "t1", "creq_new", DECISION_WAIT_MS);
    expect(state).toEqual({ state: "decided", decision: { kind: "decline", reason: "not-retryable" } });
    expect(answers).toBe(3);
  });

  it("reports a built-in that is not there", async () => {
    const bb = {
      sdk: { plugins: { experimental_discoverRpc: async (): Promise<unknown[]> => [] } },
    } as unknown as BbPluginApi;
    expect(await waitForBuiltinDecision(bb, "t1", "creq_new")).toEqual({ state: "absent" });
  });
});
