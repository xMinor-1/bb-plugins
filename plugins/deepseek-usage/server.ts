import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, usageContract } from "./contract";

const providerId = "DeepSeek";
const localProviderId = "deepseek-personal";
const localModelIds = new Set(["deepseek-flash", "deepseek-v4-pro"]);
const window = "24h";
const cacheMs = 60_000;
const account = { plan: null, accountEmail: null, planLabel: null };

const tokenSnapshot = z.object({
  groups: z.array(z.object({
    source: z.string(),
    hostId: z.string().nullable().optional(),
    providerId: z.string().nullable().optional(),
    online: z.boolean().optional(),
    problem: z.string().nullable().optional(),
    models: z.array(z.object({
      id: z.string(),
      windows: z.object({ "24h": z.object({ total: z.number().int().nonnegative() }) }),
    })),
  })),
});

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
type ResourceList = z.infer<(typeof usageContract)["provider-usage.v1.listResources"]["output"]>;
type ResourceReading = z.infer<(typeof usageContract)["provider-usage.v1.getResource"]["output"]>;

export default function deepseekUsagePlugin(bb: BbPluginApi): void {
  const hostClient = bb.hosts.experimental_client({ contract: hostContract });
  const connectedHosts = async () => (await bb.sdk.hosts.list())
    .filter((host) => host.status === "connected" && host.type !== "ephemeral");
  const cached = new Map<string, { observedAt: number; planLabel: string }>();

  async function localTokens(hostId: string, refresh: boolean) {
    const snapshot = await bb.sdk.plugins.callRpc({
      pluginId: "model-usage",
      method: "tokens",
      input: { maxAgeMs: 120_000, force: refresh },
      outputSchema: tokenSnapshot,
      signal: AbortSignal.timeout(6000),
    }).catch(() => null);
    const group = snapshot?.groups.find((item) => item.source === "opencode" &&
      item.hostId === hostId && item.providerId === localProviderId && item.online !== false && !item.problem);
    const models = group?.models.filter((model) => localModelIds.has(model.id));
    return models?.length ? models.reduce((total, model) => total + model.windows[window].total, 0) : null;
  }

  bb.rpc.register(usageContract, {
    async "provider-usage.v1.listResources"(): Promise<ResourceList> {
      const hosts = await connectedHosts();
      const configured = await Promise.all(hosts.map(async (host) => ({
        host,
        present: await hostClient.call("hasCredential", {}, { hostId: host.id, timeoutMs: 2500 }).catch(() => false),
      })));
      return {
        resources: configured.filter(({ present }) => present).map(({ host }) => ({
          accountKey: null,
          id: host.id,
          providerId,
          label: providerId,
          scope: { kind: "host", hostId: host.id, hostName: host.name },
        })),
      };
    },
    async "provider-usage.v1.getResource"({ resourceId, refresh }): Promise<ResourceReading> {
      const host = (await connectedHosts()).find((candidate) => candidate.id === resourceId);
      if (!host) return { accountKey: null, observedAt: null, usage: { status: "unauthenticated", ...account } };

      const previous = cached.get(host.id);
      if (!refresh && previous && Date.now() - previous.observedAt < cacheMs) {
        return {
          accountKey: null,
          observedAt: previous.observedAt,
          usage: { status: "ok", ...account, planLabel: previous.planLabel, windows: [] },
        };
      }

      const [balance, tokens] = await Promise.all([
        hostClient.call("readBalance", {}, { hostId: host.id, timeoutMs: 8000 }).catch(() => null),
        localTokens(host.id, refresh),
      ]);
      if (balance?.status === "unauthenticated") {
        cached.delete(host.id);
        return { accountKey: null, observedAt: null, usage: { status: "unauthenticated", ...account } };
      }
      if (balance?.status !== "ok") {
        return {
          accountKey: null,
          observedAt: previous?.observedAt ?? null,
          usage: { status: "error", ...account, message: balance?.message ?? "DeepSeek API · balance unavailable" },
        };
      }

      const amounts = balance.balances
        .map(({ currency, total_balance }) => new Intl.NumberFormat("en", {
          style: "currency", currency, currencyDisplay: "narrowSymbol",
        }).format(Number(total_balance)))
        .join(" / ");
      const planLabel = tokens === null ? amounts : amounts + " · " + compact.format(tokens) + " tok/24h";
      const observedAt = Date.now();
      cached.set(host.id, { observedAt, planLabel });
      return { accountKey: null, observedAt, usage: { status: "ok", ...account, planLabel, windows: [] } };
    },
  }, { experimental_discoverable: true });
  bb.onDispose(() => cached.clear());
}
