import { readFile, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { z } from "zod";
import { balanceItem, balanceResult, hostContract } from "./contract";

const apiUrl = "https://api.deepseek.com/user/balance";
const credentials = [
  { path: "deepseek-api.env", dotenv: true },
  { path: "deepseek-opencode.key", dotenv: false },
];
const apiResponse = z.object({ balance_infos: z.array(balanceItem).min(1) });

async function credentialFile() {
  const secretDir = join(homedir(), "secrets");
  for (const candidate of credentials) {
    const path = join(secretDir, candidate.path);
    const info = await lstat(path).catch(() => null);
    if (info?.isFile() && (info.mode & 0o777) === 0o600 && info.size > 0 && info.size <= 4096) {
      return { path, dotenv: candidate.dotenv };
    }
  }
  return null;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async hasCredential() {
      return (await credentialFile()) !== null;
    },
    async readBalance(): Promise<z.infer<typeof balanceResult>> {
      const file = await credentialFile();
      if (!file) return { status: "unauthenticated" };

      try {
        const content = await readFile(file.path, "utf8");
        const key = file.dotenv ? parseEnv(content).DEEPSEEK_API_KEY : content.trim();
        if (!key || !/^sk-[A-Za-z0-9_-]+$/.test(key)) return { status: "unauthenticated" };

        const response = await fetch(apiUrl, {
          headers: { Authorization: "Bearer " + key },
          redirect: "error",
          signal: AbortSignal.timeout(6000),
        });
        if (response.status === 401 || response.status === 403) return { status: "unauthenticated" };
        if (!response.ok) return { status: "error", message: "DeepSeek API · HTTP " + response.status };

        const parsed = apiResponse.safeParse(await response.json());
        if (!parsed.success) return { status: "error", message: "DeepSeek API · invalid balance response" };
        return { status: "ok", balances: parsed.data.balance_infos };
      } catch {
        return { status: "error", message: "DeepSeek API · balance unavailable" };
      }
    },
  },
});
