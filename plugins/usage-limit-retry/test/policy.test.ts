import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  classifyLimit,
  clampReason,
  decideRetry,
  formatUtc,
  parseProviders,
  toLimitSettings,
  type DecisionInput,
  type FailureFacts,
  type LimitSettings,
  type WallClock,
} from "../src/shared/policy";

// A failure seen on 2026-12-10 at 21:46 UTC; the server runs on UTC+2.
const NOW = Date.UTC(2026, 11, 10, 21, 46, 31);
const utc = (year: number, month: number, day: number, hour: number, minute: number, second = 0): number =>
  Date.UTC(year, month - 1, day, hour, minute, second);
const localEpoch = (wall: WallClock): number =>
  Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour - 2, wall.minute, wall.second);
const ctx = (allowPastReset = false) => ({ now: NOW, allowPastReset, localEpoch });

const ZAI =
  "Provider error — Internal error: Usage limit reached for 5 hour. Your limit will reset at 2026-12-11 09:30:26: {\"service\":\"session\",\"errorName\":\"APIError\"}";

function facts(text: string, extra: Partial<FailureFacts> = {}): FailureFacts {
  return { category: null, httpStatusCode: null, text, rateLimits: null, ...extra };
}

function input(extra: Partial<DecisionInput> = {}): DecisionInput {
  return {
    providerId: "acp-opencode",
    attemptNumber: 1,
    facts: facts(ZAI),
    builtin: { kind: "decline", reason: "not-retryable" },
    retryQueued: false,
    now: NOW,
    random: 0,
    localEpoch,
    ...extra,
  };
}

const settings = (extra: Partial<LimitSettings> = {}): LimitSettings => ({
  ...DEFAULT_SETTINGS,
  ...extra,
});

describe("classifyLimit", () => {
  it("reads the reset of a usage limit printed as text in China Standard Time", () => {
    expect(classifyLimit(facts(ZAI), ctx())).toEqual({
      kind: "limit",
      resetAtMs: utc(2026, 12, 11, 1, 30, 26),
      resetSource: "text",
    });
  });

  it("reads a reset printed without a zone in the server's zone", () => {
    const verdict = classifyLimit(
      facts("Rate limit reached. Your limit will reset at 2026-12-11 00:30:00"),
      ctx(),
    );
    expect(verdict).toEqual({ kind: "limit", resetAtMs: utc(2026, 12, 10, 22, 30), resetSource: "text" });
  });

  it("takes the zone that fits the stated window when the server's does not", () => {
    // 00:30 in UTC+2 would be 45 minutes away and fits; in UTC it would be
    // 2 h 44 m away and fits too: the server's zone is tried first.
    const verdict = classifyLimit(
      facts("usage limit reached for 5 hours. limit will reset at 2026-12-11 02:00:00"),
      ctx(),
    );
    expect(verdict).toEqual({ kind: "limit", resetAtMs: utc(2026, 12, 11, 0, 0), resetSource: "text" });
  });

  it("reads an ISO time with its own zone", () => {
    const verdict = classifyLimit(
      facts("rate limit exceeded, resets at 2026-12-11T03:30:00+05:30"),
      ctx(),
    );
    expect(verdict).toEqual({ kind: "limit", resetAtMs: utc(2026, 12, 10, 22, 0), resetSource: "text" });
  });

  it("reads a Unix reset from JSON fields, in seconds and in milliseconds", () => {
    const at = utc(2026, 12, 11, 2, 0);
    const seconds = classifyLimit(facts(`429 {"error":{"resets_at":${at / 1000}}}`), ctx());
    const milliseconds = classifyLimit(facts(`429 {"error":{"nextResetTime":${at}}}`), ctx());
    expect(seconds).toEqual({ kind: "limit", resetAtMs: at, resetSource: "text" });
    expect(milliseconds).toEqual(seconds);
  });

  it("counts a relative wait from now", () => {
    const cases: Array<[string, number]> = [
      ["Rate limit reached. Please try again in 1h 2m 5s.", 3725_000],
      ["rate limit exceeded, retry in 5m30s", 330_000],
      ["Too many requests. Retry after 120 seconds.", 120_000],
      ['429 {"retry_after": 7}', 7_000],
      ["Rate limit. available in 2 hours and 30 minutes", 9000_000],
      ["rate limit, retry-after: 90", 90_000],
    ];
    for (const [text, waitMs] of cases) {
      expect(classifyLimit(facts(text), ctx())).toEqual({
        kind: "limit",
        resetAtMs: NOW + waitMs,
        resetSource: "text",
      });
    }
  });

  it("reads a Retry-After header written as an HTTP date", () => {
    const verdict = classifyLimit(facts("429 Too Many Requests\nRetry-After: Fri, 11 Dec 2026 02:00:00 GMT"), ctx());
    expect(verdict).toEqual({ kind: "limit", resetAtMs: utc(2026, 12, 11, 2, 0), resetSource: "text" });
  });

  it("takes the reset from the structured rate-limit state", () => {
    const verdict = classifyLimit(
      facts("", {
        category: "rate-limit",
        rateLimits: {
          status: "blocked",
          kind: "subscription-window",
          windows: [
            { status: "allowed", resetsAtMs: NOW + 60_000 },
            { status: "blocked", resetsAtMs: NOW + 3_600_000 },
            { status: "blocked", resetsAtMs: null },
          ],
        },
      }),
      ctx(),
    );
    expect(verdict).toEqual({
      kind: "limit",
      resetAtMs: NOW + 3_600_000,
      resetSource: "rate-limit state",
    });
  });

  it("leaves a limit without a time open", () => {
    for (const text of [
      "rate limit reached, slow down",
      "Resource has been exhausted (e.g. check quota).",
      "Provider error — Request throttled",
      "APIError: 429",
      "You exceeded your current quota, please check your plan and billing details.",
      'Internal error: Provider request failed with HTTP 429: {"detail":{"error":"ConcurrencyLimitModel","message":"Model concurrency limit reached"}}',
      '{"detail":{"error":"ConcurrencyLimitModel","message":"Model concurrency limit reached"}}',
      "ConcurrencyLimitModel",
      "Parallel processed requests limit exceeded: 3/2",
      "6/5 requests in parallel for generation endpoint",
    ]) {
      expect(classifyLimit(facts(text), ctx()), text).toEqual({
        kind: "limit",
        resetAtMs: null,
        resetSource: null,
      });
    }
  });

  it("does not take other failures for a limit", () => {
    for (const text of [
      "Provider error — Internal error: session crashed",
      "Model response failed with HTTP 500",
      "Processed 3/5 files in parallel",
      "Command thread.start failed",
      "Not logged in: please run `claude auth login`",
      "connect ECONNREFUSED 127.0.0.1:8080",
      "context window exceeded",
      "The server is overloaded",
      "prompt is too long: 215000 tokens > 200000 maximum",
      "",
    ]) {
      expect(classifyLimit(facts(text), ctx()).kind, text).toBe("other");
    }
  });

  it("takes a category that rules out a limit over the words", () => {
    expect(classifyLimit(facts("rate limit reached", { category: "unauthorized" }), ctx()).kind).toBe("other");
    expect(classifyLimit(facts("rate limit reached", { category: "billing" }), ctx()).kind).toBe("billing");
    expect(classifyLimit(facts("rate limit reached", { category: "internal" }), ctx()).kind).toBe("limit");
  });

  it("treats a credit or spend limit as billing", () => {
    expect(classifyLimit(facts("insufficient_quota: check your plan and billing details"), ctx()).kind).toBe(
      "billing",
    );
    expect(
      classifyLimit(
        facts("", {
          category: "rate-limit",
          httpStatusCode: 429,
          rateLimits: { status: "blocked", kind: "credits", windows: [] },
        }),
        ctx(),
      ).kind,
    ).toBe("billing");
    // With a time to wait for, the words alone do not make it billing.
    expect(
      classifyLimit(facts("insufficient_quota, resets in 1 hour"), ctx()),
    ).toEqual({ kind: "limit", resetAtMs: NOW + 3_600_000, resetSource: "text" });
  });

  it("takes status 429 as a limit without any words", () => {
    expect(classifyLimit(facts("", { httpStatusCode: 429 }), ctx()).kind).toBe("limit");
  });

  it("does not trust a reset that cannot be one", () => {
    // A plain time more than a week away, or already past, is not a reset.
    expect(classifyLimit(facts("rate limit, resets at 2027-03-01 00:00:00"), ctx())).toEqual({
      kind: "limit",
      resetAtMs: null,
      resetSource: null,
    });
    expect(classifyLimit(facts("rate limit, resets at 2026-12-01 00:00:00"), ctx())).toEqual({
      kind: "limit",
      resetAtMs: null,
      resetSource: null,
    });
    expect(classifyLimit(facts("rate limit, resets at 2026-12-11 00:61:00"), ctx())).toEqual({
      kind: "limit",
      resetAtMs: null,
      resetSource: null,
    });
  });

  it("reads the same words in the server's zone when they are not the Coding Plan's", () => {
    // Not the Coding Plan's wording: the +8 hint does not apply.
    const verdict = classifyLimit(facts("rate limit reached for 5 hours. resets at 2026-12-11 00:30:00"), ctx());
    expect(verdict).toEqual({ kind: "limit", resetAtMs: utc(2026, 12, 10, 22, 30), resetSource: "text" });
  });
});

describe("decideRetry", () => {
  it("queues the retry a little after the reset", () => {
    const decision = decideRetry(input({ random: 0.5 }), settings());
    expect(decision).toEqual({
      action: "retry",
      sendAt: utc(2026, 12, 11, 1, 30, 26) + 30_000 + 60_000,
      resetAtMs: utc(2026, 12, 11, 1, 30, 26),
      reason: "Usage limit: retry after the reset at 2026-12-11 01:30 UTC",
    });
  });

  it("steps aside when the built-in Provider retry queued one", () => {
    expect(decideRetry(input({ builtin: { kind: "retry", reason: "Rate limited", sendAt: NOW } }), settings())).toEqual(
      { action: "skip", reason: "a retry is already queued" },
    );
    expect(decideRetry(input({ retryQueued: true, builtin: null }), settings())).toEqual({
      action: "skip",
      reason: "a retry is already queued",
    });
  });

  it("respects the built-in's own declines and ignores a missing decision", () => {
    expect(
      decideRetry(input({ builtin: { kind: "decline", reason: "beyond-maximum-wait" } }), settings()),
    ).toEqual({ action: "skip", reason: "built-in Provider retry declined: beyond-maximum-wait" });
    for (const builtin of [
      null,
      { kind: "decline" as const, reason: "attempts-exhausted" },
      { kind: "decline" as const, reason: "no-rate-limit-state" },
    ]) {
      expect(decideRetry(input({ builtin }), settings()).action).toBe("retry");
    }
  });

  it("gives up past the maximum wait and at the attempt cap", () => {
    expect(decideRetry(input(), settings({ maxWaitMs: 60_000 }))).toEqual({
      action: "skip",
      reason: "reset is 4 h away, past the maximum wait",
    });
    expect(decideRetry(input(), settings({ maxWaitMs: 0 })).action).toBe("retry");
    expect(decideRetry(input({ attemptNumber: 12 }), settings())).toEqual({
      action: "skip",
      reason: "attempts exhausted (12/12)",
    });
    expect(decideRetry(input({ attemptNumber: 11 }), settings()).action).toBe("retry");
  });

  it("keeps to the providers it was told to handle", () => {
    const scoped = settings({ providers: ["codex", "claude-code"] });
    expect(decideRetry(input(), scoped)).toEqual({
      action: "skip",
      reason: "provider acp-opencode is not in the provider list",
    });
    expect(decideRetry(input({ providerId: null }), scoped).action).toBe("skip");
    expect(decideRetry(input({ providerId: "codex" }), scoped).action).toBe("retry");
  });

  it("polls with a doubling wait when there is no reset time", () => {
    const open = facts("rate limit reached, slow down");
    const minutes: Record<number, number> = { 1: 1, 2: 2, 3: 4, 4: 8, 5: 15, 9: 15 };
    for (const [attemptNumber, waitMinutes] of Object.entries(minutes)) {
      const decision = decideRetry(input({ facts: open, attemptNumber: Number(attemptNumber) }), settings());
      expect(decision, `attempt ${attemptNumber}`).toEqual({
        action: "retry",
        sendAt: NOW + waitMinutes * 60_000,
        resetAtMs: null,
        reason: `Usage limit, no reset time given: next attempt in ${waitMinutes} min`,
      });
    }
  });

  it("uses initialPollMs and seconds formatting when starting below a minute", () => {
    const open = facts(
      'Internal error: Provider request failed with HTTP 429: {"detail":{"error":"ConcurrencyLimitModel","message":"Model concurrency limit reached"}}',
    );
    const shortPoll = settings({ initialPollMs: 30_000, pollMs: 180_000, maxAttempts: 8 });
    expect(decideRetry(input({ facts: open, attemptNumber: 1, random: 0 }), shortPoll)).toEqual({
      action: "retry",
      sendAt: NOW + 30_000,
      resetAtMs: null,
      reason: "Usage limit, no reset time given: next attempt in 30 sec",
    });
    expect(decideRetry(input({ facts: open, attemptNumber: 1, random: 0.99 }), shortPoll)).toEqual({
      action: "retry",
      sendAt: NOW + Math.round(30_000 * (1 + 0.99 * 0.2)),
      resetAtMs: null,
      reason: "Usage limit, no reset time given: next attempt in 36 sec",
    });
    expect(decideRetry(input({ facts: open, attemptNumber: 2, random: 0 }), shortPoll)).toEqual({
      action: "retry",
      sendAt: NOW + 60_000,
      resetAtMs: null,
      reason: "Usage limit, no reset time given: next attempt in 1 min",
    });
    expect(decideRetry(input({ facts: open, attemptNumber: 3, random: 0 }), shortPoll)).toEqual({
      action: "retry",
      sendAt: NOW + 120_000,
      resetAtMs: null,
      reason: "Usage limit, no reset time given: next attempt in 2 min",
    });
    expect(decideRetry(input({ facts: open, attemptNumber: 4, random: 0 }), shortPoll)).toEqual({
      action: "retry",
      sendAt: NOW + 180_000,
      resetAtMs: null,
      reason: "Usage limit, no reset time given: next attempt in 3 min",
    });
    expect(toLimitSettings({ initialPollSeconds: 30, pollMinutes: 3, maxAttempts: 8 })).toMatchObject({
      initialPollMs: 30_000,
      pollMs: 180_000,
      maxAttempts: 8,
    });
  });

  it("polls instead of trusting a reset that is already past", () => {
    const stale = facts("rate limit, resets at 2026-12-10 20:00:00");
    expect(decideRetry(input({ facts: stale }), settings()).reason).toBe(
      "Usage limit, no reset time given: next attempt in 1 min",
    );
  });

  it("sends a passed reset at once in a sweep", () => {
    const decision = decideRetry(input({ facts: facts("rate limit, resets at 2026-12-10 20:00:00"), allowPastReset: true }), settings());
    expect(decision).toEqual({
      action: "retry",
      sendAt: NOW + 30_000,
      resetAtMs: utc(2026, 12, 10, 18, 0),
      reason: "Usage limit: retry after the reset at 2026-12-10 18:00 UTC",
    });
  });

  it("keeps the reason short enough for the queued row", () => {
    expect(clampReason(`a${"b".repeat(500)}`)).toHaveLength(200);
    expect(formatUtc(utc(2026, 12, 11, 1, 5))).toBe("2026-12-11 01:05 UTC");
  });
});

describe("parseProviders", () => {
  it("reads a comma list or one id per line, without doubles", () => {
    expect(parseProviders("acp-opencode, codex\nclaude-code\ncodex")).toEqual([
      "acp-opencode",
      "codex",
      "claude-code",
    ]);
    expect(parseProviders("  ")).toEqual([]);
  });
});
