import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import type { TestProject } from "vitest/node";
import { webRoot } from "./paths.ts";

/** A made-up token value; the build tests assert it never reaches the output. */
export const SENTINEL_TOKEN = "sentinel-bearer-7f3a9c1e5b2d4a60";

declare module "vitest" {
  export interface ProvidedContext {
    buildDir: string;
  }
}

/**
 * One production build for every test file, into a temp folder. The sentinel is in the build's
 * environment under the names a token could plausibly take, including VITE_ ones, so a build that
 * leaked it would show.
 */
export default async function setup(project: TestProject) {
  const outDir = await mkdtemp(join(tmpdir(), "whenture-web-build-"));
  process.env.VITE_DEV_TOKEN = SENTINEL_TOKEN;
  process.env.VITE_DEV_BEARER = SENTINEL_TOKEN;
  process.env.VITE_E2E_BEARER = SENTINEL_TOKEN;
  process.env.E2E_BEARER = SENTINEL_TOKEN;
  // Vitest sets NODE_ENV to "test"; the build under test is the production one.
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await build({
      root: webRoot,
      mode: "production",
      logLevel: "silent",
      build: { outDir, emptyOutDir: true },
    });
  } finally {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
  }
  project.provide("buildDir", outDir);
  return async () => {
    await rm(outDir, { recursive: true, force: true });
  };
}
