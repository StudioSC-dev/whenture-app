import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, posix, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./repo.ts";

const SELF = relative(repoRoot, import.meta.filename)
  .split(sep)
  .join("/");
/** Embeds deliberately bad import strings as samples for its own purity scanner. */
const SAMPLE_HOLDERS = new Set(["packages/core/test/permissions.acceptance.test.ts"]);
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** Hosts of the public OpenStreetMap services, which only packages/adapters may call. */
const OSM_HOSTS = /nominatim\.openstreetmap\.org|overpass-api\.de|overpass\.[a-z.]*\/api/i;

/** Literal specifiers of static imports, re-exports and `import("...")` calls. */
function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specs.push(match[1] as string);
  }
  return specs;
}

const ADAPTERS = "@whenture/adapters";
const OSM_SUBPATHS = new Set(["nominatim", "overpass"]);
/** The API composition root picks the place adapters from config, so it alone may import them. */
const COMPOSITION_ROOT = "apps/api/src/main.ts";

/** Why a file outside packages/adapters must not hold this specifier, or null when fine. */
function adapterViolation(file: string, spec: string): string | null {
  const inBusinessCode = file.startsWith("packages/ports/") || file.startsWith("packages/core/");
  if (spec === ADAPTERS) return "imports the adapters package root";
  if (spec.startsWith(`${ADAPTERS}/`)) {
    const sub = spec.slice(ADAPTERS.length + 1).split("/")[0] ?? "";
    if (inBusinessCode) return `imports adapters subpath ${sub}`;
    if (OSM_SUBPATHS.has(sub) && file !== COMPOSITION_ROOT) return `imports the ${sub} adapter`;
    return null;
  }
  if (spec.startsWith(".")) {
    const resolved = posix.normalize(posix.join(dirname(file), spec));
    if (resolved === "packages/adapters" || resolved.startsWith("packages/adapters/")) {
      return "reaches into packages/adapters by relative path";
    }
  }
  return null;
}

/** All violations in one file's source. Used by the regression cases below. */
function violationsIn(file: string, source: string): string[] {
  const found: string[] = [];
  for (const spec of importSpecifiers(source)) {
    const why = adapterViolation(file, spec);
    if (why) found.push(`${file}: ${why} (${spec})`);
  }
  if (OSM_HOSTS.test(source)) found.push(`${file}: names a Nominatim or Overpass host`);
  return found;
}

function trackedSource(): string[] {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, env, encoding: "utf8" })
    .split("\0")
    .filter(
      (f) =>
        SOURCE.test(f) &&
        f !== SELF &&
        !SAMPLE_HOLDERS.has(f) &&
        !f.startsWith("packages/adapters/"),
    );
}

describe("no vendor in business code", () => {
  it("scans every tracked source file outside packages/adapters", () => {
    const files = trackedSource();
    expect(files.length).toBeGreaterThan(50);
    expect(files.some((f) => f.startsWith("apps/"))).toBe(true);
    expect(files.some((f) => f.startsWith("packages/ports/"))).toBe(true);
  });

  it("no tracked file outside packages/adapters reaches the vendors or the adapters root", () => {
    const offenders = trackedSource().flatMap((file) =>
      violationsIn(file, readFileSync(`${repoRoot}/${file}`, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  describe("the guard itself", () => {
    it.each([
      ['import { NominatimPlaces } from "@whenture/adapters";', "packages/core/src/x.ts"],
      ['export * from "@whenture/adapters";', "apps/api/src/x.ts"],
      [
        'import { OverpassPlaces } from "../../adapters/src/overpass/index.ts";',
        "packages/ports/src/x.ts",
      ],
      ['import("../../adapters/src/nominatim/index.ts")', "packages/ports/src/x.ts"],
      ['import { N } from "@whenture/adapters/nominatim";', "apps/api/src/x.ts"],
      ['export { O } from "@whenture/adapters/overpass";', "apps/web/src/x.ts"],
      ['import { s } from "@whenture/adapters/oidc-jwks";', "packages/core/src/x.ts"],
      ['await fetch("https://nominatim.openstreetmap.org/search?q=x");', "scripts/probe.mjs"],
      ['fetch("https://overpass-api.de/api/interpreter")', "spikes/x/run.ts"],
    ])("flags %s in %s", (source, file) => {
      expect(violationsIn(file, source)).not.toEqual([]);
    });

    it.each([
      ['import { s } from "@whenture/adapters/oidc-jwks";', "apps/api/src/main.ts"],
      [
        'import { NominatimPlaces } from "@whenture/adapters/nominatim";\nimport { OverpassPlaces } from "@whenture/adapters/overpass";',
        "apps/api/src/main.ts",
      ],
      ['import { FsBlobStore } from "@whenture/adapters/fs-blob";', "apps/scraper/src/config.ts"],
      ['import { x } from "./local.ts";', "packages/ports/src/x.ts"],
      ['import { x } from "../ports/src/index.ts";', "packages/core/src/x.ts"],
    ])("allows %s in %s", (source, file) => {
      expect(violationsIn(file, source)).toEqual([]);
    });
  });
});
