import { describe, expect, it } from "vitest";
import {
  classifyLimit,
  decideRetry,
  DEFAULT_SETTINGS,
  toLimitSettings,
  type FailureFacts,
  type WallClock,
} from "../src/shared/policy";

const NOW = Date.UTC(2026, 11, 10, 21, 46, 31);
const ctx = {
  now: NOW,
  allowPastReset: false,
  localEpoch: (wall: WallClock): number =>
    Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second),
};

// Error text comes from a provider and can be anything. Only the first 4000
// characters are read, and every pattern on them is bounded, so no input can
// make a classification slow.
describe("hostile error text", () => {
  it("is classified in bounded time whatever it holds", () => {
    const samples = [
      "reset ".repeat(1_500_000),
      "a".repeat(10_000_000),
      "reset at 20".repeat(800_000),
      "rate limit, retry in 1".repeat(900_000),
      "reset".repeat(2_000_000),
      "reset at ".repeat(4000),
      "retry in 1m ".repeat(900_000),
      "429 ".repeat(2_500_000),
      `"resets_at":"${"1".repeat(9_000_000)}"`,
      "quota ".repeat(1_400_000),
    ];
    for (const text of samples) {
      const facts: FailureFacts = { category: null, httpStatusCode: null, text, rateLimits: null };
      const started = performance.now();
      const verdict = classifyLimit(facts, ctx);
      const decision = decideRetry(
        { providerId: null, attemptNumber: 1, facts, builtin: null, retryQueued: false, now: NOW, random: 0.5, localEpoch: ctx.localEpoch },
        DEFAULT_SETTINGS,
      );
      expect(performance.now() - started, text.slice(0, 20)).toBeLessThan(250);
      expect(["limit", "other"]).toContain(verdict.kind);
      expect(["retry", "skip"]).toContain(decision.action);
    }
  });

  it("handles hostile initialPollSeconds and extreme attempts without NaN", () => {
    const facts: FailureFacts = { category: null, httpStatusCode: 429, text: "429", rateLimits: null };
    for (const initialPollSeconds of [-10, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "bad" as unknown as number]) {
      const configured = toLimitSettings({ initialPollSeconds, pollMinutes: 5, maxAttempts: 2000 });
      expect(Number.isFinite(configured.initialPollMs)).toBe(true);
      expect(configured.initialPollMs).toBeGreaterThanOrEqual(0);
      for (const attemptNumber of [1, 1500]) {
        const decision = decideRetry(
          { providerId: null, attemptNumber, facts, builtin: null, retryQueued: false, now: NOW, random: 0.5, localEpoch: ctx.localEpoch },
          configured,
        );
        expect(decision.action).toBe("retry");
        if (decision.action === "retry") {
          expect(Number.isFinite(decision.sendAt)).toBe(true);
        }
      }
    }
    const rawNan = decideRetry(
      { providerId: null, attemptNumber: 1, facts, builtin: null, retryQueued: false, now: NOW, random: Number.NaN, localEpoch: ctx.localEpoch },
      { ...DEFAULT_SETTINGS, initialPollMs: Number.NaN, pollMs: Number.POSITIVE_INFINITY },
    );
    expect(rawNan.action).toBe("retry");
    if (rawNan.action === "retry") {
      expect(Number.isFinite(rawNan.sendAt)).toBe(true);
    }
  });
});
