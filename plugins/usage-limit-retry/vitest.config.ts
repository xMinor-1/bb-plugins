import { defineConfig } from "vitest/config";

// The policy is pure and the flow runs against a fake bb: no service, no DOM.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["node_modules/**", "dist/**"],
    testTimeout: 20_000,
  },
});
