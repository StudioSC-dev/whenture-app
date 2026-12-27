import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.WEB_E2E_PORT ?? 4173);
const BASE_URL = `http://127.0.0.1:${PORT}`;

/**
 * Runs against `vite preview` of the built app (run `pnpm --filter @whenture/web build` first). The
 * preview proxies `/v1` to WEB_API_PROXY_TARGET (default http://127.0.0.1:8787). The real-API
 * scenario needs E2E_BEARER, a dev token minted for a user the API knows; e2e:local sets all of it up.
 */
export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.spec.ts",
  workers: 2,
  retries: 0,
  reporter: [["list"]],
  outputDir: "test-results",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: BASE_URL,
    // Service workers are blocked so page.route sees every request; the build test covers the worker.
    serviceWorkers: "block",
  },
  webServer: {
    command: `pnpm exec vite preview --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
