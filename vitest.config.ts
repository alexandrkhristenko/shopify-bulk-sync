import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    pool: "forks",
    // The large file test must pass with this limit, in megabytes.
    poolOptions: { forks: { execArgv: ["--max-old-space-size=256"] } },
  },
});
