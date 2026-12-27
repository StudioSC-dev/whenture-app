import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // One Postgres 18 container for every file (test/global-setup.ts). Files run one at a time:
    // they share that database, and the browser test launches one headless shell.
    globalSetup: ["./test/global-setup.ts"],
    fileParallelism: false,
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
