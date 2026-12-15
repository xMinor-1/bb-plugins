// The flow around one failed turn: read the facts, let the built-in Provider
// retry go first, and queue the retry the policy asks for.

import { z } from "zod";
import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { waitForBuiltinDecision, type BuiltinState } from "./builtin";
import {
  classifyLimit,
  decideRetry,
  type Decision,
  type FailureFacts,
  type LimitSettings,
  type WallClock,
} from "../shared/policy";

export type TurnFailedEvent = PluginThreadEventPayloads["turn.failed"];
export type ThreadQueuedMessage = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["queue"]["list"]>
>[number];

type RetryDecision = Extract<Decision, { action: "retry" }>;

export interface FlowContext {
  bb: BbPluginApi;
  /** Thread id → the retry this plugin queued and that has not left the queue yet. */
  pending: Map<string, PendingRetry>;
  settings(): LimitSettings;
  /** Waits for the built-in decision; tests replace it. */
  builtin(bb: BbPluginApi, threadId: string, requestId: string): Promise<BuiltinState>;
}

/** What this plugin queued for one thread, kept until the row leaves the queue. */
export interface PendingRetry {
  queuedMessageId: string;
  threadId: string;
  requestId: string;
  sendAt: number;
  reason: string;
  scheduledAt: number;
}

export interface SweepRow {
  threadId: string;
  title: string | null;
  action: "scheduled" | "skipped" | "failed";
  sendAt: number | null;
  reason: string;
}

const PENDING_PREFIX = "pending:";
/** Threads a sweep reads at most: it is for the threads in error now. */
const SWEEP_LIMIT = 500;
const PAGE_SIZE = 100;
const now = (): number => Date.now();

const errorData = z.object({
  message: z.string().optional(),
  detail: z.string().optional(),
  code: z.string().optional(),
});
const requestData = z.object({ requestId: z.string().optional() });

/** The same wall-clock time in the server's own zone, for resets printed without one. */
export function localEpoch(wall: WallClock): number {
  return new Date(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
  ).getTime();
}

// ——— the failed turn ———————————————————————————————————————————

export async function handleTurnFailed(ctx: FlowContext, event: TurnFailedEvent): Promise<void> {
  const { bb } = ctx;
  const threadId = event.threadId;
  try {
    const settings = ctx.settings();
    const scope = await readProvider(bb, threadId, settings);
    if (!scope.inScope) {
      bb.log.info(`Skipped ${threadId}: provider is not in the provider list`);
      return;
    }
    const facts = failureFacts(event, (await readErrorText(bb, threadId)) ?? "");
    // Not a limit is not this plugin's business: the log stays quiet.
    if (classifyLimit(facts, { now: now(), allowPastReset: false, localEpoch }).kind !== "limit") {
      return;
    }
    const state = await ctx.builtin(bb, threadId, event.requestId);
    const retryQueued = (await bb.sdk.threads.queue.list({ threadId })).some(isRetryRow);
    const decision = decideRetry(
      {
        providerId: scope.providerId,
        attemptNumber: event.attemptNumber,
        facts,
        builtin: state.state === "decided" ? state.decision : null,
        retryQueued,
        now: now(),
        random: Math.random(),
        localEpoch,
      },
      settings,
    );
    if (decision.action === "skip") {
      bb.log.info(`Skipped ${threadId}: ${decision.reason}`);
      return;
    }
    const record = await scheduleRetry(ctx, threadId, event.requestId, decision);
    if (record === null) return;
    bb.log.info(
      `Scheduled attempt ${event.attemptNumber + 1} for ${threadId} at ${new Date(record.sendAt).toISOString()}: ${record.reason}`,
    );
  } catch (error) {
    bb.log.error(`Could not schedule a retry for ${threadId}: ${messageOf(error)}`);
  }
}

// ——— a thread that moves on —————————————————————————————————————

/** A row of this plugin left the queue: nothing is pending any more. */
export async function forgetRow(ctx: FlowContext, entry: ThreadQueuedMessage): Promise<void> {
  const record = pendingOf(ctx, entry.threadId);
  if (record === undefined || record.queuedMessageId !== entry.id) return;
  await forget(ctx, entry.threadId);
}

/**
 * Another turn started while a retry was still waiting: the person, or
 * another plugin, already moved the thread on, and the retry would only add a
 * stray "Please continue." later.
 */
export async function cancelIfMovedOn(ctx: FlowContext, threadId: string): Promise<void> {
  const { bb } = ctx;
  const record = pendingOf(ctx, threadId);
  if (record === undefined) return;
  try {
    const row = (await bb.sdk.threads.queue.list({ threadId })).find(
      (candidate) => candidate.id === record.queuedMessageId,
    );
    if (row === undefined) {
      await forget(ctx, threadId);
      return;
    }
    // Core takes a retry out of the schedule itself when a newer message comes
    // and keeps the row for the record: there is nothing left to cancel.
    if (isSuperseded(row)) {
      await forget(ctx, threadId);
      return;
    }
    // A row whose time has come is this retry leaving, not the thread moving on.
    if (row.sendAt === null || row.sendAt <= now() + 1_000) return;
    await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: row.id });
    await forget(ctx, threadId);
    bb.log.info(`Cancelled the scheduled retry for ${threadId}: the thread moved on`);
  } catch (error) {
    bb.log.warn(`Could not check the scheduled retry for ${threadId}: ${messageOf(error)}`);
  }
}

/** The thread is archived or deleted, and core dropped its queued rows with it. */
export async function forget(ctx: FlowContext, threadId: string): Promise<void> {
  ctx.pending.delete(threadId);
  await ctx.bb.storage.kv.delete(pendingKey(threadId)).catch(() => undefined);
}

/** Fills `pending` with what was queued before a restart; the rows themselves survive in core. */
export async function loadPending(ctx: FlowContext): Promise<void> {
  const keys = await ctx.bb.storage.kv.list(PENDING_PREFIX).catch(() => [] as string[]);
  for (const key of keys) {
    const threadId = key.slice(PENDING_PREFIX.length);
    if (threadId === "" || ctx.pending.has(threadId)) continue;
    const record = await ctx.bb.storage.kv
      .get<PendingRetry>(key)
      .catch(() => undefined);
    if (isPendingRetry(record, threadId)) ctx.pending.set(threadId, record);
  }
}

function isPendingRetry(value: unknown, threadId: string): value is PendingRetry {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.threadId === threadId &&
    typeof record.queuedMessageId === "string" &&
    typeof record.requestId === "string" &&
    typeof record.sendAt === "number" &&
    typeof record.reason === "string" &&
    typeof record.scheduledAt === "number"
  );
}

// ——— the threads in error right now ———————————————————————————

/**
 * Re-checks the threads that sit in error now. A thread that failed while
 * this plugin was not loaded has no scheduled retry; here its last error is
 * read again and, for a limit whose reset has passed, the retry goes out at
 * once.
 */
export async function sweepFailedThreads(ctx: FlowContext, dryRun: boolean): Promise<SweepRow[]> {
  const rows: SweepRow[] = [];
  const settings = ctx.settings();
  let offset = 0;
  while (offset < SWEEP_LIMIT) {
    const threads = await ctx.bb.sdk.threads.list({ limit: PAGE_SIZE, offset });
    for (const thread of threads) {
      if (thread.status !== "error" || thread.archivedAt !== null || thread.deletedAt !== null) {
        continue;
      }
      rows.push(await sweepThread(ctx, thread, settings, dryRun));
    }
    if (threads.length < PAGE_SIZE) break;
    offset += threads.length;
  }
  return rows;
}

async function sweepThread(
  ctx: FlowContext,
  thread: { id: string; title: string | null },
  settings: LimitSettings,
  dryRun: boolean,
): Promise<SweepRow> {
  const { bb } = ctx;
  const threadId = thread.id;
  const row = { threadId, title: thread.title, sendAt: null };
  try {
    const scope = await readProvider(bb, threadId, settings);
    if (!scope.inScope) return { ...row, action: "skipped", reason: "provider is not in the provider list" };
    const requestId = (await failedRequestId(bb, threadId)) ?? (await lastRequestId(bb, threadId));
    if (requestId === null) return { ...row, action: "skipped", reason: "no failed turn to retry" };
    const facts: FailureFacts = {
      category: null,
      httpStatusCode: null,
      text: (await readErrorText(bb, threadId)) ?? "",
      rateLimits: null,
    };
    const verdict = classifyLimit(facts, { now: now(), allowPastReset: true, localEpoch });
    if (verdict.kind !== "limit") {
      return {
        ...row,
        action: "skipped",
        reason:
          verdict.kind === "billing"
            ? "credit or spend limit: there is nothing to wait for"
            : "not a usage limit",
      };
    }
    const retryQueued = (await bb.sdk.threads.queue.list({ threadId })).some(isRetryRow);
    const decision = decideRetry(
      {
        providerId: scope.providerId,
        attemptNumber: 1,
        facts,
        builtin: null,
        retryQueued,
        allowPastReset: true,
        now: now(),
        random: Math.random(),
        localEpoch,
      },
      settings,
    );
    if (decision.action === "skip") return { ...row, action: "skipped", reason: decision.reason };
    if (!dryRun && (await scheduleRetry(ctx, threadId, requestId, decision)) === null) {
      return { ...row, action: "failed", reason: "core did not queue the retry" };
    }
    return { ...row, action: "scheduled", sendAt: decision.sendAt, reason: decision.reason };
  } catch (error) {
    return { ...row, action: "failed", reason: messageOf(error) };
  }
}

// ——— reading and bookkeeping ———————————————————————————————————

async function readProvider(
  bb: BbPluginApi,
  threadId: string,
  settings: LimitSettings,
): Promise<{ providerId: string | null; inScope: boolean }> {
  // Without a provider list nothing is read: the provider does not matter.
  if (settings.providers.length === 0) return { providerId: null, inScope: true };
  const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
  const providerId = thread?.providerId ?? null;
  return { providerId, inScope: providerId !== null && settings.providers.includes(providerId) };
}

function failureFacts(event: TurnFailedEvent, text: string): FailureFacts {
  return {
    category: event.errorInfo?.category ?? null,
    httpStatusCode: event.errorInfo?.httpStatusCode ?? null,
    text,
    rateLimits: event.rateLimits ?? null,
  };
}

/** The provider's own words: `turn.failed` carries classifications, not text. */
async function readErrorText(bb: BbPluginApi, threadId: string): Promise<string | null> {
  try {
    const rows = await bb.sdk.threads.events.list({
      threadId,
      types: ["provider/error", "system/error"],
      order: "desc",
      limit: "1",
    });
    const row = rows[0];
    if (row === undefined || (row.type !== "provider/error" && row.type !== "system/error")) {
      return null;
    }
    const data = errorData.parse(row.data);
    return (
      [
        data.message,
        data.detail,
        row.type === "system/error" && data.code !== undefined ? `(${data.code})` : undefined,
      ]
        .filter((part): part is string => typeof part === "string" && part !== "")
        .join(" — ") || null
    );
  } catch {
    return null;
  }
}

async function failedRequestId(bb: BbPluginApi, threadId: string): Promise<string | null> {
  const failedTurn = (await bb.sdk.threads.get({ threadId }).catch(() => null)) as {
    failedTurn?: { turnRequestId?: string } | null;
  } | null;
  const requestId = failedTurn?.failedTurn?.turnRequestId;
  return typeof requestId === "string" && requestId !== "" ? requestId : null;
}

async function lastRequestId(bb: BbPluginApi, threadId: string): Promise<string | null> {
  try {
    const rows = await bb.sdk.threads.events.list({
      threadId,
      types: ["client/turn/requested"],
      order: "desc",
      limit: "1",
    });
    const row = rows[0];
    if (row === undefined || row.type !== "client/turn/requested") return null;
    return requestData.parse(row.data).requestId ?? null;
  } catch {
    return null;
  }
}

/** A retry core will still send. One it superseded stays on the queue for the record only. */
function isRetryRow(row: ThreadQueuedMessage): boolean {
  return row.payload.kind === "retry" && !isSuperseded(row);
}

/** Core superseded the row: a newer message came, and it will not be sent. */
export function isSuperseded(row: ThreadQueuedMessage): boolean {
  // Read by name: older SDK types do not list this wait yet.
  return (row.waitingOn as { kind?: string } | null | undefined)?.kind === "superseded";
}

async function scheduleRetry(
  ctx: FlowContext,
  threadId: string,
  requestId: string,
  decision: RetryDecision,
): Promise<PendingRetry | null> {
  const result = await ctx.bb.sdk.threads.retry({
    threadId,
    turnRequestId: requestId,
    sendAt: decision.sendAt,
    reason: decision.reason,
  });
  if (result.delivery !== "queued") return null;
  const record: PendingRetry = {
    queuedMessageId: result.queuedMessageId,
    threadId,
    requestId,
    sendAt: result.sendAt ?? decision.sendAt,
    reason: decision.reason,
    scheduledAt: now(),
  };
  ctx.pending.set(threadId, record);
  await ctx.bb.storage.kv.set(pendingKey(threadId), record).catch(() => undefined);
  return record;
}

function pendingOf(ctx: FlowContext, threadId: string): PendingRetry | undefined {
  return ctx.pending.get(threadId);
}

function pendingKey(threadId: string): string {
  return `${PENDING_PREFIX}${threadId}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
