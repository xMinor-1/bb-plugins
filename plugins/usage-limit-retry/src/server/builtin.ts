// Reads what the built-in Provider retry decided for a failed request.
//
// The built-in records one decision per thread and publishes it through the
// discoverable `decision.get` RPC. This plugin steps in only where that
// decision is a decline, so it waits for the record of its own request before
// deciding, the way Automations and Workflows do.

import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BuiltinDecision } from "../shared/policy";

const PLUGIN_ID = "provider-retry";
const METHOD = "decision.get";

/** The built-in answers within its own handler, which waits five seconds at most. */
export const DECISION_WAIT_MS = 8_000;
const POLL_MS = 100;

const decisionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("decline"), reason: z.string() }),
  z.object({ kind: z.literal("retry"), reason: z.string(), sendAt: z.number() }),
]);
const diagnosticSchema = z
  .object({ requestId: z.string(), decision: decisionSchema })
  .nullish();

export type BuiltinState =
  | { state: "decided"; decision: BuiltinDecision }
  | /** The built-in plugin is disabled or not loaded. */
  { state: "absent" }
  | /** No record of this request arrived in time. */
  { state: "unknown" };

/**
 * Waits for the built-in's record of `requestId`. The record is per thread and
 * keeps the last decision, so an older request's record is not the answer.
 */
export async function waitForBuiltinDecision(
  bb: BbPluginApi,
  threadId: string,
  requestId: string,
  waitMs: number = DECISION_WAIT_MS,
): Promise<BuiltinState> {
  const published = await bb.sdk.plugins
    .experimental_discoverRpc({ pluginId: PLUGIN_ID, method: METHOD })
    .catch(() => []);
  if (!published.some((method) => method.pluginId === PLUGIN_ID && method.method === METHOD)) {
    return { state: "absent" };
  }
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const diagnostic = await bb.sdk.plugins.callRpc({
        pluginId: PLUGIN_ID,
        method: METHOD,
        input: { threadId },
        outputSchema: diagnosticSchema,
        signal: AbortSignal.timeout(5_000),
      });
      if (diagnostic?.requestId === requestId) return { state: "decided", decision: diagnostic.decision };
    } catch {
      return { state: "unknown" };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { state: "unknown" };
    await sleep(Math.min(POLL_MS, remaining));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
