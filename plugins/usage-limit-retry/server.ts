// bb-plugin-usage-limit-retry — backend entry.
//
// bb's built-in Provider retry re-runs a failed turn when the provider reports
// a structured rate limit with a known reset. An agent that reports a usage
// limit as plain text gets no retry at all: the built-in declines the turn and
// the thread stays in error after the limit has lifted. This plugin reads the
// reset time from the provider's own words and queues the retry for that
// moment, on any provider and model. It acts only where the built-in declined,
// so the two never queue two retries for one turn.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  DEFAULT_SETTINGS,
  MAXIMUM_WAIT_MS,
  toLimitSettings,
} from "./src/shared/policy";
import { waitForBuiltinDecision } from "./src/server/builtin";
import { registerCli } from "./src/server/cli";
import {
  cancelIfMovedOn,
  forget,
  forgetRow,
  handleTurnFailed,
  loadPending,
  type FlowContext,
  type PendingRetry,
} from "./src/server/retryFlow";

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define({
    maximumWait: {
      type: "select",
      label: "Maximum automatic wait",
      description: "Do not schedule a retry when the reset is farther away than this.",
      options: Object.keys(MAXIMUM_WAIT_MS),
      default: "6 hours",
    },
    maxAttempts: {
      type: "number",
      label: "Maximum attempts",
      description: "Attempts for one failed turn, counting the original one.",
      default: DEFAULT_SETTINGS.maxAttempts,
    },
    initialPollSeconds: {
      type: "number",
      label: "First polling interval (seconds)",
      description:
        "Starting wait between attempts when the provider gave no reset time. Doubles on each attempt up to the longest polling interval.",
      default: DEFAULT_SETTINGS.initialPollMs / 1000,
    },
    pollMinutes: {
      type: "number",
      label: "Longest polling interval (minutes)",
      description:
        "Maximum wait between attempts when the provider gave no reset time, reached by doubling from the first polling interval.",
      default: DEFAULT_SETTINGS.pollMs / 60_000,
    },
    resetPadSeconds: {
      type: "number",
      label: "Delay after the reset (seconds)",
      description: "How long after the reset time the retry goes out.",
      default: DEFAULT_SETTINGS.resetPadMs / 1000,
    },
    spreadSeconds: {
      type: "number",
      label: "Spread (seconds)",
      description:
        "A random extra wait, so threads that failed together do not wake together.",
      default: DEFAULT_SETTINGS.spreadMs / 1000,
    },
    providers: {
      type: "string",
      label: "Providers",
      description: "Provider ids to handle, separated by commas or line breaks. Empty: every provider.",
      experimental_multiline: true,
      default: "",
    },
  });

  let current = toLimitSettings(await settings.get());
  settings.onChange((next) => {
    current = toLimitSettings(next);
  });

  const ctx: FlowContext = {
    bb,
    pending: new Map<string, PendingRetry>(),
    settings: () => current,
    builtin: waitForBuiltinDecision,
  };
  await loadPending(ctx);

  bb.events.on("turn.failed", (event) => {
    void handleTurnFailed(ctx, event);
  });
  bb.events.on("message.dispatched", ({ entry }) => {
    void forgetRow(ctx, entry);
  });
  bb.events.on("message.cancelled", ({ entry }) => {
    void forgetRow(ctx, entry);
  });
  bb.events.on("thread.active", ({ thread }) => {
    void cancelIfMovedOn(ctx, thread.id);
  });
  bb.events.on("thread.archived", ({ thread }) => {
    void forget(ctx, thread.id);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    void forget(ctx, thread.id);
  });

  registerCli(bb, ctx);
  bb.log.info("loaded");
}

