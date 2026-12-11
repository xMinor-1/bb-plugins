import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const balanceItem = z.object({
  currency: z.enum(["USD", "CNY"]),
  total_balance: z.string().regex(/^\d{1,12}(?:\.\d{1,6})?$/),
});

export const balanceResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), balances: z.array(balanceItem).min(1) }),
  z.object({ status: z.literal("unauthenticated") }),
  z.object({ status: z.literal("error"), message: z.string() }),
]);

export const hostContract = defineRpcContract({
  hasCredential: { input: z.object({}), output: z.boolean(), experimental_retryable: true },
  readBalance: { input: z.object({}), output: balanceResult, experimental_retryable: true },
});

const accountFields = {
  plan: z.null(),
  accountEmail: z.null(),
  planLabel: z.string().nullable(),
};

export const usageContract = defineRpcContract({
  "provider-usage.v1.listResources": {
    experimental_description: "DeepSeek API accounts with a local credential on connected hosts.",
    input: z.object({}),
    output: z.object({
      resources: z.array(z.object({
        accountKey: z.null(),
        id: z.string().min(1),
        providerId: z.string().min(1),
        label: z.string().min(1),
        scope: z.object({ kind: z.literal("host"), hostId: z.string().min(1), hostName: z.string().min(1) }),
      })),
    }),
  },
  "provider-usage.v1.getResource": {
    experimental_description: "Live prepaid balance and local OpenCode token usage for DeepSeek.",
    input: z.object({ resourceId: z.string().min(1), refresh: z.boolean() }),
    output: z.object({
      accountKey: z.null(),
      observedAt: z.number().int().nonnegative().nullable(),
      usage: z.discriminatedUnion("status", [
        z.object({ status: z.literal("ok"), ...accountFields, windows: z.tuple([]) }),
        z.object({ status: z.literal("unauthenticated"), ...accountFields }),
        z.object({ status: z.literal("error"), ...accountFields, message: z.string() }),
      ]),
    }),
  },
});
