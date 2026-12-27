import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { CLOUD_WORKERS } from "./e2e-cloud/trip-travelers.ts";

/**
 * The cloud build's scenarios (e2e-cloud/). test/cloud/cloud-e2e.test.ts starts everything they
 * need (Postgres, the test issuer, the API serving each cloud build) and passes the URLs in
 * CLOUD_APP_URL, CLOUD_DEV_APP_URL and CLOUD_ISSUER_URL, so there is no web server to start here.
 */
export default defineConfig({
  testDir: "e2e-cloud",
  testMatch: "**/*.spec.ts",
  workers: CLOUD_WORKERS,
  retries: 0,
  // Files run side by side. sign-in.spec.ts counts the test issuer's requests, so it runs first
  // and alone: any other file's sign-in would change the count.
  projects: [
    { name: "sign-in", testMatch: "**/sign-in.spec.ts" },
    { name: "app", testIgnore: "**/sign-in.spec.ts", dependencies: ["sign-in"] },
  ],
  reporter: [["list"]],
  outputDir: process.env.CLOUD_E2E_OUTPUT ?? join(tmpdir(), "whenture-cloud-e2e-results"),
  use: {
    ...devices["Desktop Chrome"],
    ...(process.env.CLOUD_APP_URL ? { baseURL: process.env.CLOUD_APP_URL } : {}),
    // Service workers are blocked so every request is seen; the build test covers the worker.
    serviceWorkers: "block",
  },
});
