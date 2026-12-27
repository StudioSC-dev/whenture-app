import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // One Postgres 18 container for every file (test/global-setup.ts). Files run one at a time
    // because they share that database.
    globalSetup: ["./test/global-setup.ts"],
    fileParallelism: false,
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
