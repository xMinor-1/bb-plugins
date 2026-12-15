// `bb usage-limit-retry`: what is waiting, what a message would do, and a
// re-check of the threads that sit in error now.

import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import {
  classifyLimit,
  decideRetry,
  formatUtc,
  type FailureFacts,
} from "../shared/policy";
import { isSuperseded, localEpoch, sweepFailedThreads, type FlowContext } from "./retryFlow";

const json = { type: "boolean", description: "Emit machine-readable JSON" } as const;
const iso = (atMs: number | null): string | null =>
  atMs === null ? null : new Date(atMs).toISOString();

export function registerCli(bb: BbPluginApi, ctx: FlowContext): void {
  bb.cli.register(
    defineCli({
      name: "usage-limit-retry",
      summary: "Retry a thread that stopped on a usage limit, on any provider",
      description:
        "Works next to the built-in Provider retry and steps in where that one " +
        "declined: the reset time is read from the provider's error text.",
      usageErrorExitCode: 2,
      commands: {
        status: cliCommand({
          summary: "Show the retries this plugin has scheduled",
          options: { json },
          async run(input) {
            const retries: Array<{
              threadId: string;
              sendAt: string;
              reason: string;
            }> = [];
            for (const [threadId, record] of ctx.pending) {
              const row = (await bb.sdk.threads.queue.list({ threadId }).catch(() => [])).find(
                (candidate) => candidate.id === record.queuedMessageId,
              );
              // A row that is gone, or that core took out of the schedule when a
              // newer message came, was sent, cancelled or superseded.
              if (row === undefined || isSuperseded(row)) {
                ctx.pending.delete(threadId);
                continue;
              }
              retries.push({
                threadId,
                sendAt: new Date(record.sendAt).toISOString(),
                reason: record.reason,
              });
            }
            retries.sort((left, right) => left.sendAt.localeCompare(right.sendAt));
            if (input.options.json) return { exitCode: 0, stdout: JSON.stringify({ retries }, null, 2) };
            return {
              exitCode: 0,
              stdout:
                retries.length === 0
                  ? "No usage-limit retries are scheduled.\n"
                  : retries.map((retry) => `${retry.threadId}\t${retry.sendAt}\t${retry.reason}`).join("\n") + "\n",
            };
          },
        }),
        simulate: cliCommand({
          summary: "Show what a provider error would schedule",
          description:
            "Classifies the message the way a failed turn would be classified and prints the retry it schedules.",
          positionals: [{ name: "message", description: "The provider's error text", required: true }],
          options: {
            json,
            category: { type: "string", description: "errorInfo.category, when core had one" },
            status: {
              type: "integer",
              min: 100,
              max: 599,
              description: "HTTP status code, when the provider sent one",
            },
            attempt: {
              type: "integer",
              min: 1,
              max: 1000,
              default: 1,
              description: "The attempt that failed; 1 is the original dispatch",
            },
            provider: { type: "string", description: "The thread's provider id" },
          },
          run(input) {
            const now = Date.now();
            const facts: FailureFacts = {
              category: input.options.category ?? null,
              httpStatusCode: input.options.status ?? null,
              text: input.positionals.message,
              rateLimits: null,
            };
            const verdict = classifyLimit(facts, { now, allowPastReset: false, localEpoch });
            const decision = decideRetry(
              {
                providerId: input.options.provider ?? null,
                attemptNumber: input.options.attempt,
                facts,
                builtin: null,
                retryQueued: false,
                now,
                // The middle of the random spread: what a retry schedules on average.
                random: 0.5,
                localEpoch,
              },
              ctx.settings(),
            );
            const report = {
              verdict: {
                kind: verdict.kind,
                resetAt:
                  verdict.kind === "limit" ? iso(verdict.resetAtMs) : null,
                resetSource: verdict.kind === "limit" ? verdict.resetSource : null,
              },
              decision: {
                action: decision.action,
                sendAt: decision.action === "retry" ? iso(decision.sendAt) : null,
                reason: decision.reason,
              },
            };
            if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(report, null, 2) };
            const reset =
              verdict.kind === "limit" && verdict.resetAtMs !== null
                ? `resets at ${formatUtc(verdict.resetAtMs)} (${verdict.resetSource})`
                : "no reset time found";
            return {
              exitCode: 0,
              stdout:
                `${verdict.kind}: ${reset}\n` +
                (decision.action === "retry"
                  ? `retry at ${formatUtc(decision.sendAt)}: ${decision.reason}\n`
                  : `no retry: ${decision.reason}\n`),
            };
          },
        }),
        sweep: cliCommand({
          summary: "Re-check the threads that sit in error now",
          description:
            "For every thread in error whose last error is a usage limit, schedules the retry " +
            "the policy asks for: at once when the reset has passed, at the reset otherwise.",
          options: {
            json,
            "dry-run": {
              type: "boolean",
              description: "Print what would be scheduled without scheduling it",
            },
          },
          async run(input) {
            const rows = await sweepFailedThreads(ctx, input.options["dry-run"]);
            if (input.options.json) return { exitCode: 0, stdout: JSON.stringify({ threads: rows }, null, 2) };
            if (rows.length === 0) return { exitCode: 0, stdout: "No threads are in error.\n" };
            const note = input.options["dry-run"] ? " (dry run)" : "";
            return {
              exitCode: 0,
              stdout:
                rows
                  .map((row) =>
                    [
                      row.threadId,
                      (row.title ?? "").replace(/\s+/gu, " ").slice(0, 48),
                      `${row.action}${note}`,
                      row.sendAt === null ? "" : formatUtc(row.sendAt),
                      row.reason,
                    ].join("\t"),
                  )
                  .join("\n") + "\n",
            };
          },
        }),
      },
    }),
  );
}
