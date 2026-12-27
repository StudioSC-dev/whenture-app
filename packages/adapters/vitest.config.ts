import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The S3 tests start a container, which can be slow when other packages' tests run alongside
    hookTimeout: 180_000,
    testTimeout: 30_000,
  },
});
