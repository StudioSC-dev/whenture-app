import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { AppOptions } from "../../src/app.ts";
import type { FlightLookups } from "../../src/features/flights/types.ts";
import type { AppDeps } from "../../src/types.ts";
import { apiDir } from "../helpers.ts";

/* STU-951 AC1: the flight lookup, the request-path boundary. */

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

/** Files under src that import the flight schedules port or its fake. */
function portImporters(): string[] {
  const pattern = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']@whenture\/ports(?:\/fakes)?["']/g;
  return sourceFiles(srcDir)
    .filter((file) =>
      [...readFileSync(file, "utf8").matchAll(pattern)].some((m) =>
        /(?:^|[\s,])(?:type\s+)?(?:FlightSchedules|FakeFlightSchedules)(?:\s+as\s+\w+)?\s*(?:,|$)/.test(
          m[1] ?? "",
        ),
      ),
    )
    .map(rel)
    .sort();
}

// Compile-time half: `pnpm check` fails if a request could be handed the port.
type HasSchedules = "schedules" extends keyof AppDeps ? true : false;
type HasFlights = "flights" extends keyof AppDeps ? true : false;
type OptionIsPort =
  NonNullable<AppOptions["flights"]> extends FlightLookups
    ? "legs" extends keyof NonNullable<AppOptions["flights"]>
      ? true
      : false
    : true;
const appDepsHasSchedules: HasSchedules = false;
const appDepsHasFlights: HasFlights = false;
const optionIsPort: OptionIsPort = false;

const RUNNER = "features/flights/runner.ts";
const ROUTES = "features/flights/routes.ts";

describe("queued flight lookup", () => {
  it("no flight port on the request path", () => {
    expect([appDepsHasSchedules, appDepsHasFlights, optionIsPort]).toEqual([false, false, false]);
    const types = readFileSync(join(srcDir, "types.ts"), "utf8");
    const appDeps = types.slice(types.indexOf("export interface AppDeps"));
    const body = appDeps.slice(0, appDeps.indexOf("\n}"));
    expect(body).not.toMatch(/^\s*(?:schedules|flights)\??\s*:/m);

    // Only main.ts and the runner import the port; the routes see the runner as FlightLookups.
    const importers = portImporters();
    expect(importers).toEqual([RUNNER, "main.ts"]);

    // Handlers reach neither the runner nor main.ts, directly or not.
    const requestPath = closure(["app.ts", ROUTES]);
    expect(requestPath.has(ROUTES)).toBe(true);
    expect(requestPath.has("features/flights/types.ts")).toBe(true);
    expect(requestPath.has(RUNNER)).toBe(false);
    expect(requestPath.has("features/flights/legs.ts")).toBe(false);
    expect(requestPath.has("main.ts")).toBe(false);
    // The walk is not blind: main.ts does reach the runner.
    expect(closure(["main.ts"]).has(RUNNER)).toBe(true);

    // The routes call nothing but the runner's start and wait.
    const routes = readFileSync(join(srcDir, ROUTES), "utf8");
    const used = [...routes.matchAll(/\blookups\??\.(\w+)/g)].map((m) => m[1]);
    expect(new Set(used)).toEqual(new Set(["start", "attempted"]));
  });
});
