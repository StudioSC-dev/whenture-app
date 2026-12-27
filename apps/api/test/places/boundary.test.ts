import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { AppDeps } from "../../src/types.ts";
import { apiDir } from "../helpers.ts";

/* AC12: queued place search, the request-path boundary. */

const srcDir = join(apiDir, "src");
const rel = (file: string) => relative(srcDir, file);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Relative modules a file imports or re-exports, resolved to absolute paths. */
function relativeImports(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const pattern = /^[^"'`\n]*(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/gm;
  return [...text.matchAll(pattern)].map((m) => resolve(dirname(file), m[1] ?? ""));
}

/** Every module reachable from the entry files through relative imports. */
function closure(entries: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = entries.map((e) => join(srcDir, e));
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...relativeImports(file));
  }
  return new Set([...seen].map(rel));
}

/** Files under src that import the `Places` port type from `@whenture/ports`. */
function placesImporters(): string[] {
  const pattern = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']@whenture\/ports["']/g;
  return sourceFiles(srcDir)
    .filter((file) =>
      [...readFileSync(file, "utf8").matchAll(pattern)].some((m) =>
        /(?:^|[\s,])(?:type\s+)?Places(?:\s+as\s+\w+)?\s*(?:,|$)/.test(m[1] ?? ""),
      ),
    )
    .map(rel)
    .sort();
}

// Compile-time half: `pnpm check` fails if AppDeps gains a places member.
type HasPlaces = "places" extends keyof AppDeps ? true : false;
const appDepsHasPlaces: HasPlaces = false;

const RUNNER = "features/places/runner.ts";
const COMPOSER = "features/places/compose.ts";

describe("queued place search", () => {
  it("no places port on the request path", () => {
    // AppDeps has no places member.
    expect(appDepsHasPlaces).toBe(false);
    const types = readFileSync(join(srcDir, "types.ts"), "utf8");
    const appDeps = types.slice(types.indexOf("export interface AppDeps"));
    const body = appDeps.slice(0, appDeps.indexOf("\n}"));
    expect(body).toContain("routing: Routing;");
    expect(body).not.toMatch(/^\s*places\??\s*:/m);

    // Only main.ts, the runner and the composer import the Places type.
    const importers = placesImporters();
    expect(importers).toContain(RUNNER);
    expect(importers).toContain(COMPOSER);
    for (const file of importers) expect(["main.ts", RUNNER, COMPOSER], file).toContain(file);

    // Handlers and services reach neither the runner nor the composer, directly or not.
    const requestPath = closure([
      "app.ts",
      "features/trips/routes.ts",
      "features/places/routes.ts",
      "features/trips/service/index.ts",
      "features/trips/reads.ts",
    ]);
    expect(requestPath.has("features/trips/service/places.ts")).toBe(true);
    expect(requestPath.has(RUNNER)).toBe(false);
    expect(requestPath.has(COMPOSER)).toBe(false);
    expect(requestPath.has("main.ts")).toBe(false);
    // The walk is not blind: main.ts does reach both.
    const fromMain = closure(["main.ts"]);
    expect(fromMain.has(RUNNER)).toBe(true);
    expect(fromMain.has(COMPOSER)).toBe(true);
  });
});
