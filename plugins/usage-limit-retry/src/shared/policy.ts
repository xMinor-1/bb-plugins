// usage-limit-retry — the decision engine.
//
// Pure functions over plain data: no BB imports, no clock and no randomness of
// its own. Everything time-dependent arrives in the input, so the policy is
// unit-testable and `bb usage-limit-retry simulate` can replay a failure
// without waiting for one.

/** The provider's error text is untrusted: only this prefix is read. */
export const MAX_TEXT = 4000;
/** A reason is shown verbatim on the queued row. */
export const REASON_MAX_LENGTH = 200;
/** Nobody waits longer than this for a reset: past it, a timestamp is not one. */
const MAX_FUTURE_MS = 7 * 24 * 60 * 60 * 1000;

export interface RateLimitWindow {
  status: string;
  resetsAtMs: number | null;
}

export interface RateLimits {
  status: string;
  kind?: string;
  windows?: readonly RateLimitWindow[];
}

export interface FailureFacts {
  /** `errorInfo.category` of the failed turn, when core had one. */
  category: string | null;
  httpStatusCode: number | null;
  /** The provider's own words: the error event's message and detail. */
  text: string;
  /** The rate-limit snapshot of `turn.failed`, when the provider reports one. */
  rateLimits: RateLimits | null;
}

export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface ClassifyContext {
  now: number;
  /** A sweep re-checks threads that failed earlier, so their reset may be past. */
  allowPastReset: boolean;
  /** The same wall-clock time in the server's own time zone, as epoch ms. */
  localEpoch(wall: WallClock): number;
}

export type ResetSource = "rate-limit state" | "text";

export type LimitVerdict =
  | { kind: "limit"; resetAtMs: number | null; resetSource: ResetSource | null }
  | { kind: "billing" }
  | { kind: "other" };

export interface LimitSettings {
  /** Give up when the reset is farther away than this. 0 disables. */
  maxWaitMs: number;
  /** Total attempts for one failed turn, counting the original dispatch as 1. */
  maxAttempts: number;
  /** Starting wait between two attempts when no reset time is known. */
  initialPollMs: number;
  /** Longest wait between two attempts when no reset time is known. */
  pollMs: number;
  /** Wait after the reset before the attempt, for clock skew. */
  resetPadMs: number;
  /** Random extra wait, so threads that failed together do not wake together. */
  spreadMs: number;
  /** Provider ids this plugin handles. Empty means every provider. */
  providers: readonly string[];
}

export const MAXIMUM_WAIT_MS: Record<string, number> = {
  "1 hour": 60 * 60 * 1000,
  "6 hours": 6 * 60 * 60 * 1000,
  "24 hours": 24 * 60 * 60 * 1000,
  "No limit": 0,
};

export const DEFAULT_SETTINGS: LimitSettings = {
  maxWaitMs: 6 * 60 * 60 * 1000,
  maxAttempts: 12,
  initialPollMs: 60 * 1000,
  pollMs: 15 * 60 * 1000,
  resetPadMs: 30 * 1000,
  spreadMs: 120 * 1000,
  providers: [],
};

/** A setting as a non-negative whole number, or the default when it is unreadable. */
function count(value: unknown, fallback: number): number {
  const number = Number(value);
  return Math.max(0, Math.round(Number.isFinite(number) ? number : fallback));
}

export function toLimitSettings(
  values: Record<string, string | number | boolean | undefined>,
): LimitSettings {
  return {
    maxWaitMs: MAXIMUM_WAIT_MS[String(values.maximumWait)] ?? DEFAULT_SETTINGS.maxWaitMs,
    maxAttempts: Math.max(1, count(values.maxAttempts, DEFAULT_SETTINGS.maxAttempts)),
    initialPollMs:
      count(values.initialPollSeconds, DEFAULT_SETTINGS.initialPollMs / 1000) * 1000,
    pollMs: count(values.pollMinutes, DEFAULT_SETTINGS.pollMs / 60_000) * 60_000,
    resetPadMs: count(values.resetPadSeconds, DEFAULT_SETTINGS.resetPadMs / 1000) * 1000,
    spreadMs: count(values.spreadSeconds, DEFAULT_SETTINGS.spreadMs / 1000) * 1000,
    providers: parseProviders(String(values.providers ?? "")),
  };
}

export type BuiltinDecision =
  | { kind: "retry"; reason: string; sendAt: number }
  | { kind: "decline"; reason: string };

export interface DecisionInput {
  providerId: string | null;
  /** The attempt that just failed: 1 is the original dispatch. */
  attemptNumber: number;
  facts: FailureFacts;
  /** What the built-in Provider retry decided for this same failed request. */
  builtin: BuiltinDecision | null;
  /** A retry row is already queued on the thread. */
  retryQueued: boolean;
  /** Set by a sweep, which may find that the reset has already passed. */
  allowPastReset?: boolean;
  now: number;
  /** Uniform sample in [0, 1). */
  random: number;
  localEpoch(wall: WallClock): number;
}

export type Decision =
  | { action: "retry"; sendAt: number; reason: string; resetAtMs: number | null }
  | { action: "skip"; reason: string };

// ——— classification ———————————————————————————————————————————

/** Categories that say "this is not a limit" all by themselves. */
const NOT_A_LIMIT = new Set([
  "active-turn-not-steerable",
  "bad-request",
  "context-window-exceeded",
  "max-output-tokens",
  "max-turns",
  "policy",
  "sandbox",
  "structured-output-retries",
  "thread-rollback-failed",
  "too-many-failed-attempts",
  "unauthorized",
]);

// Every pattern starts with a fixed word or digit and uses only bounded
// quantifiers, so matching stays linear in the length of the text.
const LIMIT =
  /\b(?:usage limit|rate[ _-]?limits?|too many requests|throttl(?:ed|ing)|quota|limits? (?:reached|exceeded)|exceeded (?:the |your )?[\w-]{1,20} limit|(?:request|daily|weekly|monthly|concurren(?:cy|t)) limits?|concurrencylimit\w{0,32}|\d{1,4}\/\d{1,4} requests in parallel|resource (?:has been )?exhausted|429)\b/i;

const BILLING =
  /\b(?:insufficient[_ ]quota|insufficient (?:balance|credits?|funds)|out of (?:credits?|balance)|no credits? left|credit balance|credits? (?:exhausted|used up|depleted|ran out)|billing hard (?:limit|cap)|payment required|exceeded your budget|add credits|purchase credits?|top up (?:your |the )?balance)\b/i;

const RESET_KEYWORD = "(?:reset|resets|retry|try again|available)";
/** `keyword … YYYY-MM-DD HH:MM[:SS]`, with an optional zone. */
const DATETIME = new RegExp(
  `${RESET_KEYWORD}[^.\\n]{0,40}?(20\\d{2})-(\\d{2})-(\\d{2})[T ](\\d{1,2}):(\\d{2})(?::(\\d{2}))?(Z|[+-]\\d{2}:?\\d{2})?`,
  "i",
);
/** `reset_at` and friends: ten digits are seconds, thirteen are milliseconds. */
const JSON_RESET =
  /"(?:reset_at|resets_at|resetAt|resetsAt|nextResetTime|next_reset_time)"\s*:\s*"?(\d{10}(?:\.\d+)?|\d{13})"?/i;
const JSON_RETRY_AFTER = /"(?:retry_after|retryAfter|retry-after)"\s*:\s*"?(\d{1,7})"?/i;
const HEADER_RETRY_AFTER_SECONDS = /retry-after\s*[:=]\s*(\d{1,8})\b/i;
const HEADER_RETRY_AFTER_DATE =
  /\bretry-after\s*[:=]\s*((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) 20\d{2} \d{2}:\d{2}:\d{2} GMT)\b/i;
const RELATIVE_START = new RegExp(
  `${RESET_KEYWORD}[^.\\n]{0,40}?\\b(?:in|after|within)\\s+(?=\\d)`,
  "i",
);
const DURATION_TOKEN =
  /(\d+(?:\.\d+)?)\s*(milliseconds?|ms|minutes?|mins?|m|seconds?|secs?|s|hours?|hrs?|h|days?|d|weeks?|w)/iy;
const DURATION_GAP = /(?:\s*(?:,|and)?\s*)/y;
const WINDOW_LENGTH = /\bfor\s+(\d{1,3})\s*(hours?|days?|weeks?)\b/i;

const UNIT_MS: Record<string, number> = {
  millisecond: 1,
  ms: 1,
  minute: 60 * 1000,
  min: 60 * 1000,
  m: 60 * 1000,
  second: 1000,
  sec: 1000,
  s: 1000,
  hour: 60 * 60 * 1000,
  hr: 60 * 60 * 1000,
  h: 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};

interface Zone {
  /** Null reads the time in the server's own zone. */
  offsetMinutes: number | null;
  label: string;
}

/**
 * Zones to try for a reset printed without one, in order. The GLM Coding Plan
 * reports its reset in China Standard Time; anything else is read in the
 * server's zone first and then as UTC.
 */
const ZONE_HINTS: readonly { pattern: RegExp; zone: Zone }[] = [
  { pattern: /usage limit reached/i, zone: { offsetMinutes: 8 * 60, label: "UTC+8" } },
];
const LOCAL_ZONE: Zone = { offsetMinutes: null, label: "server time" };
const UTC_ZONE: Zone = { offsetMinutes: 0, label: "UTC" };

/** Says whether a failure is a limit that lifts by itself, and when. */
export function classifyLimit(facts: FailureFacts, ctx: ClassifyContext): LimitVerdict {
  const text = facts.text.slice(0, MAX_TEXT);
  if (facts.category === "billing" || facts.category === "budget-exceeded") {
    return { kind: "billing" };
  }
  if (facts.category !== null && NOT_A_LIMIT.has(facts.category)) return { kind: "other" };
  const structured = facts.category === "rate-limit" || facts.httpStatusCode === 429;
  if (!structured && !LIMIT.test(text) && !BILLING.test(text)) return { kind: "other" };
  const limits = facts.rateLimits ?? null;
  if (
    structured &&
    limits !== null &&
    (limits.kind === "credits" || limits.kind === "spend-control")
  ) {
    return { kind: "billing" };
  }
  const reset = readReset(text, limits, ctx);
  // Credit words alone do not mean billing: Gemini's daily quota and OpenAI's
  // spent balance read the same. Only a credit limit with no time to wait for
  // is one.
  if (reset === null && BILLING.test(text)) return { kind: "billing" };
  return reset === null
    ? { kind: "limit", resetAtMs: null, resetSource: null }
    : { kind: "limit", resetAtMs: reset.atMs, resetSource: reset.source };
}

interface ResetReading {
  atMs: number;
  source: ResetSource;
  /** Read from a clock rather than counted from now: a sweep may find it past. */
  absolute: boolean;
}

function readReset(
  text: string,
  limits: RateLimits | null,
  ctx: ClassifyContext,
): ResetReading | null {
  // The stated window bounds what a reset can be: a zone that puts the reset
  // further out than the window is the wrong zone.
  const windowMs = windowLengthMs(text);
  const latestMs = ctx.now + (windowMs === null ? MAX_FUTURE_MS : windowMs + 15 * 60 * 1000);
  const plausible = (atMs: number, absolute: boolean): boolean => {
    if (!(atMs <= latestMs)) return false;
    return absolute && ctx.allowPastReset ? true : atMs > ctx.now;
  };

  const state = structuredReset(limits);
  if (state !== null && plausible(state, true)) {
    return { atMs: state, source: "rate-limit state", absolute: true };
  }

  const json = JSON_RESET.exec(text);
  if (json !== null) {
    const digits = json[1]!;
    const atMs = digits.includes(".")
      ? Math.floor(Number(digits) * 1000)
      : digits.length === 13
        ? Number(digits)
        : Number(digits) * 1000;
    if (plausible(atMs, true)) return { atMs, source: "text", absolute: true };
  }

  const datetime = DATETIME.exec(text);
  if (datetime !== null) {
    const wall = wallClockOf(datetime);
    if (wall !== null) {
      const zone = datetime[7];
      if (zone !== undefined) {
        const atMs = Date.parse(`${isoDate(wall)}${zoneOf(zone)}`);
        if (plausible(atMs, true)) return { atMs, source: "text", absolute: true };
      } else {
        for (const candidate of zoneCandidates(text)) {
          const atMs =
            candidate.offsetMinutes === null
              ? ctx.localEpoch(wall)
              : zonedEpoch(wall, candidate.offsetMinutes);
          if (plausible(atMs, true)) return { atMs, source: "text", absolute: true };
        }
      }
    }
  }

  const seconds =
    JSON_RETRY_AFTER.exec(text) ?? HEADER_RETRY_AFTER_SECONDS.exec(text);
  if (seconds !== null) {
    return { atMs: ctx.now + Number(seconds[1]) * 1000, source: "text", absolute: false };
  }
  const httpDate = HEADER_RETRY_AFTER_DATE.exec(text);
  if (httpDate !== null) {
    const atMs = Date.parse(httpDate[1]!);
    if (plausible(atMs, false)) return { atMs, source: "text", absolute: false };
  }

  const relative = relativeReset(text, ctx.now);
  return relative === null ? null : { atMs: relative, source: "text", absolute: false };
}

function structuredReset(limits: RateLimits | null): number | null {
  if (limits === null || limits.status !== "blocked") return null;
  const windows = limits.windows ?? [];
  const blocked = windows.filter((window) => window.status === "blocked");
  const resets = (blocked.length > 0 ? blocked : windows)
    .map((window) => window.resetsAtMs)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return resets.length === 0 ? null : Math.max(...resets);
}

/** The unit as it was written, plural or not, in milliseconds. */
function unitMsOf(unit: string): number | undefined {
  const lower = unit.toLowerCase();
  return UNIT_MS[lower] ?? UNIT_MS[lower.replace(/s$/, "")];
}

/** `for 5 hours` in the message: how long the window is, when it says. */
function windowLengthMs(text: string): number | null {
  const match = WINDOW_LENGTH.exec(text);
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  const unitMs = unitMsOf(match[2]);
  return unitMs === undefined ? null : Number(match[1]) * unitMs;
}

function zoneCandidates(text: string): readonly Zone[] {
  const candidates: Zone[] = [];
  for (const hint of ZONE_HINTS) {
    if (hint.pattern.test(text) && !candidates.includes(hint.zone)) candidates.push(hint.zone);
  }
  return [...candidates, LOCAL_ZONE, UTC_ZONE];
}

function wallClockOf(match: RegExpExecArray): WallClock | null {
  const wall: WallClock = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] ?? 0),
  };
  const daysInMonth = new Date(Date.UTC(wall.year, wall.month, 0)).getUTCDate();
  const inRange = (value: number, min: number, max: number): boolean =>
    value >= min && value <= max;
  return inRange(wall.month, 1, 12) &&
    inRange(wall.day, 1, daysInMonth) &&
    inRange(wall.hour, 0, 23) &&
    inRange(wall.minute, 0, 59) &&
    inRange(wall.second, 0, 59)
    ? wall
    : null;
}

function zonedEpoch(wall: WallClock, offsetMinutes: number): number {
  return (
    Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) -
    offsetMinutes * 60 * 1000
  );
}

function isoDate(wall: WallClock): string {
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}`;
}

/** `+0800`, `+08:00` and `Z` in the one shape `Date.parse` reads. */
function zoneOf(zone: string): string {
  if (zone === "Z") return "Z";
  return zone.includes(":") ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
}

/** `retry in 1h 2m`, `try again after 120 seconds`: the duration after a keyword. */
function relativeReset(text: string, now: number): number | null {
  const start = RELATIVE_START.exec(text);
  if (start === null) return null;
  let index = start.index + start[0].length;
  let totalMs = 0;
  for (let token = 0; token < 8; token += 1) {
    DURATION_GAP.lastIndex = index;
    const gap = DURATION_GAP.exec(text);
    if (gap !== null) index += gap[0].length;
    DURATION_TOKEN.lastIndex = index;
    const part = DURATION_TOKEN.exec(text);
    if (part === null) break;
    const unitMs = unitMsOf(part[2]!);
    if (unitMs === undefined) break;
    totalMs += Number(part[1]) * unitMs;
    index += part[0].length;
  }
  return totalMs > 0 ? now + totalMs : null;
}

// ——— decision ————————————————————————————————————————————————

/** Declines of the built-in Provider retry that are a decision, not a gap. */
const RESPECTED_DECLINES = new Set(["beyond-maximum-wait", "pool-unavailable"]);

export function decideRetry(input: DecisionInput, settings: LimitSettings): Decision {
  if (
    settings.providers.length > 0 &&
    (input.providerId === null || !settings.providers.includes(input.providerId))
  ) {
    return skip(`provider ${input.providerId ?? "(unknown)"} is not in the provider list`);
  }
  if (input.retryQueued || input.builtin?.kind === "retry") return skip("a retry is already queued");
  if (input.builtin?.kind === "decline" && RESPECTED_DECLINES.has(input.builtin.reason)) {
    return skip(`built-in Provider retry declined: ${input.builtin.reason}`);
  }
  const attempt = Number.isFinite(input.attemptNumber)
    ? Math.max(1, Math.floor(input.attemptNumber))
    : 1;
  if (attempt >= settings.maxAttempts) {
    return skip(`attempts exhausted (${attempt}/${settings.maxAttempts})`);
  }

  const verdict = classifyLimit(input.facts, {
    now: input.now,
    allowPastReset: input.allowPastReset === true,
    localEpoch: input.localEpoch,
  });
  if (verdict.kind === "billing") {
    return skip("credit or spend limit: there is nothing to wait for");
  }
  if (verdict.kind === "other") return skip("not a usage limit");

  const random = Math.min(1, Math.max(0, Number.isFinite(input.random) ? input.random : 0));
  if (verdict.resetAtMs === null) {
    // Doubling from `initialPollMs` up to the longest polling interval:
    // transient concurrency limits clear fast, a usage window stays covered.
    const baseMs = Number.isFinite(settings.initialPollMs)
      ? Math.max(0, settings.initialPollMs)
      : DEFAULT_SETTINGS.initialPollMs;
    const maxPollMs = Number.isFinite(settings.pollMs)
      ? Math.max(0, settings.pollMs)
      : DEFAULT_SETTINGS.pollMs;
    const backoffMs =
      baseMs === 0 ? 0 : Math.min(maxPollMs, baseMs * 2 ** Math.min(30, attempt - 1));
    const waitMs = Math.round(backoffMs * (1 + random * 0.2));
    return {
      action: "retry",
      sendAt: input.now + waitMs,
      reason: clampReason(`Usage limit, no reset time given: next attempt in ${formatWait(waitMs)}`),
      resetAtMs: null,
    };
  }

  const waitMs = verdict.resetAtMs - input.now;
  if (settings.maxWaitMs > 0 && waitMs > settings.maxWaitMs) {
    return skip(`reset is ${Math.round(waitMs / 3_600_000)} h away, past the maximum wait`);
  }
  return {
    action: "retry",
    sendAt:
      Math.max(verdict.resetAtMs, input.now) +
      settings.resetPadMs +
      Math.round(random * settings.spreadMs),
    reason: clampReason(`Usage limit: retry after the reset at ${formatUtc(verdict.resetAtMs)}`),
    resetAtMs: verdict.resetAtMs,
  };
}

function skip(reason: string): Decision {
  return { action: "skip", reason };
}

export function clampReason(reason: string): string {
  const collapsed = reason.replace(/\s+/gu, " ").trim();
  return collapsed.length <= REASON_MAX_LENGTH
    ? collapsed
    : `${collapsed.slice(0, REASON_MAX_LENGTH - 1)}…`;
}

function formatWait(waitMs: number): string {
  if (waitMs <= 0) return "0 sec";
  const seconds = Math.round(waitMs / 1000);
  if (seconds < 60) return `${Math.max(1, seconds)} sec`;
  return `${Math.max(1, Math.round(waitMs / 60_000))} min`;
}

/** `2026-12-11 01:30 UTC` */
export function formatUtc(atMs: number): string {
  const date = new Date(atMs);
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
    ` ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`
  );
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** `acp-opencode, codex` or one id per line → ids. */
export function parseProviders(value: string): string[] {
  const ids: string[] = [];
  for (const raw of value.split(/[\s,]+/)) {
    const id = raw.trim();
    if (id !== "" && !ids.includes(id)) ids.push(id);
  }
  return ids;
}
