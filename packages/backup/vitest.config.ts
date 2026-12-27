import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Each file starts its own throwaway containers, so run them one at a time
    fileParallelism: false,
    hookTimeout: 180_000,
    testTimeout: 120_000,
  },
});
