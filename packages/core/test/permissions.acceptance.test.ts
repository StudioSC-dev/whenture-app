import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import * as coreIndex from "../src/index.ts";
import {
  ACTIONS,
  type Action,
  type Actor,
  classifyDocument,
  DENY_REASONS,
  DOCUMENT_KINDS,
  type DocumentClass,
  decide,
  isSensitiveDocument,
  ROLES,
  type Role,
  SENSITIVE_DOCUMENT_ROLES,
  SENSITIVITIES,
  type Target,
} from "../src/permissions.ts";
import { isSourceFile, parseSource, SOURCE_EXTENSIONS } from "./module-references.ts";
import {
  fixtureFiles,
  fixturesDir,
  type LoadedCase,
  loadPermissionCases,
  type PermissionCase,
  permissionFileSchema,
} from "./permission-fixtures.ts";
import { coreRoot, readRepoFile } from "./repo.ts";

const ALLOW = { allowed: true } as const;
const DENY = { allowed: false, reason: "no_applicable_allow_rule" } as const;
const UNKNOWN = { allowed: false, reason: "unknown_action" } as const;

const cases = loadPermissionCases();

const memberOf = (role: string, tripId = "trip-a", userId: string | null = "u-me"): Actor => ({
  userId,
  membership: { tripId, role },
  shareLink: null,
});
const linkTo = (tripId = "trip-a", userId: string | null = null): Actor => ({
  userId,
  membership: null,
  shareLink: { tripId },
});
const nobody = (userId: string | null = "u-me"): Actor => ({
  userId,
  membership: null,
  shareLink: null,
});

/* AC1 helpers: purity of packages/core/src. */

const srcDir = join(coreRoot, "src");

/** Every source file under src (all of `SOURCE_EXTENSIONS`), as posix paths relative to src. */
function sourceFiles(): string[] {
  return readdirSync(srcDir, { recursive: true, encoding: "utf8" })
    .map((name) => name.split("\\").join("/"))
    .filter(isSourceFile)
    .sort();
}

const NODE_IO = [
  "fs",
  "net",
  "http",
  "https",
  "http2",
  "dgram",
  "dns",
  "tls",
  "child_process",
  "worker_threads",
  "cluster",
];

/** Why a specifier is not allowed in packages/core/src, or null. `file` is relative to src. */
function forbidden(specifier: string, file = "x.ts"): string | null {
  const bare = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
  const root = bare.split("/")[0] ?? "";
  if (NODE_IO.includes(root)) return `Node I/O module ${specifier}`;
  if (/^@whenture\/db(\/|$)/.test(specifier)) return `database package ${specifier}`;
  if (/^@whenture\/adapters(\/|$)/.test(specifier)) return `adapters package ${specifier}`;
  if (specifier.startsWith(".")) {
    const resolved = posix.normalize(posix.join(posix.dirname(file), specifier));
    if (resolved.startsWith("..")) return `relative path leaves src: ${specifier}`;
    if (!isSourceFile(resolved)) return `relative import without a source extension: ${specifier}`;
    return null;
  }
  if (specifier === "zod") return null;
  return `dependency outside the allowed set (vendor SDK or other package): ${specifier}`;
}

function violations(source: string, file = "x.ts"): string[] {
  const parsed = parseSource(source, file);
  const out = parsed.references
    .map((ref) =>
      ref.specifier === null
        ? `${ref.via} with a computed specifier`
        : forbidden(ref.specifier, file),
    )
    .filter((reason): reason is string => reason !== null);
  for (const name of parsed.bannedGlobals) out.push(`banned global ${name}`);
  return out;
}

/** The ts job's block in the CI workflow. */
function ciJob(name: string): string {
  const ci = readRepoFile(".github/workflows/ci.yml");
  const start = ci.indexOf(`\n  ${name}:\n`);
  if (start < 0) return "";
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z][\w-]*:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

/* AC8 helpers: the PowerSync sync rules, in their standalone file in packages/db. */

const SYNC_RULES_FILE = "packages/db/sync/sync-rules.yaml";

const syncRulesSchema = z.object({
  bucket_definitions: z.record(
    z.string(),
    z.object({ parameters: z.string(), data: z.array(z.string()) }),
  ),
});

/** Collapses runs of whitespace, so a query reads the same however YAML folded it. */
const normalise = (text: string) => text.trim().replace(/\s+/g, " ");

/** The sync bucket definitions, parsed from the sync rules YAML. */
function syncBuckets(yaml: string) {
  return syncRulesSchema.parse(parseYaml(yaml)).bucket_definitions;
}

/** A bucket's parameter query, whitespace-normalised. */
function bucketParameters(yaml: string, bucket: string): string | undefined {
  const parameters = syncBuckets(yaml)[bucket]?.parameters;
  return parameters === undefined ? undefined : normalise(parameters);
}

/**
 * A bucket's data queries that mention table `app.<table>` anywhere (FROM, JOIN or a subquery),
 * in any keyword case, spacing or identifier quoting; whitespace-normalised.
 */
function bucketQueries(yaml: string, bucket: string, table: string): string[] {
  const reads = readsTable(table);
  return (syncBuckets(yaml)[bucket]?.data ?? [])
    .map(normalise)
    .filter((query) => reads.test(query));
}

/** Matches a query that mentions `app.<table>`, in any keyword case, spacing or quoting. */
function readsTable(table: string): RegExp {
  return new RegExp(`(?<![\\w."])"?app"?\\s*\\.\\s*"?${table}"?(?![\\w"])`, "i");
}

/** Tables only some people may sync: documents, preferences and settings. */
const PROTECTED_TABLES = ["document", "preference", "user_settings"] as const;

/**
 * For each protected table, every bucket with a data query that reads it, mapped to that
 * bucket's whitespace-normalised parameter query.
 */
function protectedTableAccess(yaml: string): Record<string, Record<string, string>> {
  const buckets = Object.entries(syncBuckets(yaml));
  return Object.fromEntries(
    PROTECTED_TABLES.map((table) => {
      const reads = readsTable(table);
      return [
        table,
        Object.fromEntries(
          buckets
            .filter(([, bucket]) => bucket.data.some((query) => reads.test(normalise(query))))
            .map(([name, bucket]) => [name, normalise(bucket.parameters)]),
        ),
      ];
    }),
  );
}

const ADMIN_TRIPS_PARAMETERS = `SELECT trip_id FROM app.trip_member WHERE user_id = request.user_id() AND (${SENSITIVE_DOCUMENT_ROLES.map((role) => `role = '${role}'`).join(" OR ")})`;
const MY_TRIPS_PARAMETERS = "SELECT trip_id FROM app.trip_member WHERE user_id = request.user_id()";
const ME_PARAMETERS = "SELECT request.user_id() AS user_id";

/** The only buckets that may read each protected table, and who each one is for. */
const PROTECTED_TABLE_ACCESS = {
  document: {
    my_trips: MY_TRIPS_PARAMETERS,
    my_admin_trips: ADMIN_TRIPS_PARAMETERS,
    me: ME_PARAMETERS,
  },
  preference: { me: ME_PARAMETERS },
  user_settings: { me: ME_PARAMETERS },
};

/* AC7 helper. */

/** Actions in `actions` that lack an allowed or a denied case. */
/** A denial by the rules (`no_applicable_allow_rule`); `unknown_action` never counts. */
const isDenied = (c: Pick<PermissionCase, "expected">) =>
  !c.expected.allowed && c.expected.reason === "no_applicable_allow_rule";
const isAllowed = (c: Pick<PermissionCase, "expected">) => c.expected.allowed;

function actionsMissingCoverage(
  all: readonly string[],
  list: readonly Pick<PermissionCase, "action" | "expected">[],
): string[] {
  return all.filter(
    (action) =>
      !list.some((c) => c.action === action && isAllowed(c)) ||
      !list.some((c) => c.action === action && isDenied(c)),
  );
}

/* Predicates for the cases AC6 names. */

const roleOf = (c: PermissionCase) => c.actor.membership?.role;
const noCredentials = (c: PermissionCase) =>
  c.actor.membership === null && c.actor.shareLink === null;
const isSensitiveCase = (c: PermissionCase) =>
  c.target.kind !== undefined &&
  c.target.sensitivity !== undefined &&
  isSensitiveDocument({ kind: c.target.kind, sensitivity: c.target.sensitivity });
const sensitiveDocFor = (c: PermissionCase) =>
  c.action === "document.view" &&
  c.target.sensitivity === "sensitive" &&
  typeof c.target.ownerUserId === "string" &&
  c.target.tripId !== null;
const WRITE_ACTIONS: readonly Action[] = [
  "plan.edit",
  "suggestion.decide",
  "suggestion.create",
  "comment.create",
  "attendance.set",
  "members.manage",
];
const SELF_ACCESS_ACTIONS: readonly Action[] = [
  "attendance.set",
  "document.view",
  "dietary.view",
  "preferences.view",
  "settings.view",
];

describe("permissions acceptance", () => {
  describe("core package and purity", () => {
    const pkg = JSON.parse(readFileSync(join(coreRoot, "package.json"), "utf8")) as {
      name?: string;
      private?: boolean;
      type?: string;
      exports?: Record<string, string>;
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
    };

    it("is @whenture/core, private ESM, exporting the permissions module", () => {
      expect(pkg.name).toBe("@whenture/core");
      expect(pkg.private).toBe(true);
      expect(pkg.type).toBe("module");
      expect(pkg.exports).toEqual({
        ".": "./src/index.ts",
        "./budget": "./src/budget.ts",
        "./cost-categories": "./src/cost-categories.ts",
        "./map-links": "./src/map-links.ts",
        "./permissions": "./src/permissions.ts",
        "./sort-keys": "./src/sort-keys.ts",
        "./walking-estimate": "./src/walking-estimate.ts",
      });
    });

    it("has no runtime dependency other than zod", () => {
      for (const name of Object.keys(pkg.dependencies ?? {})) expect(name).toBe("zod");
    });

    it("type-checks and tests through the shared check and test scripts", () => {
      expect(pkg.scripts?.check).toBe("tsc --noEmit");
      expect(pkg.scripts?.test).toBe("vitest run");
    });

    it("extends the strict shared tsconfig", () => {
      const tsconfig = JSON.parse(readFileSync(join(coreRoot, "tsconfig.json"), "utf8")) as {
        extends?: string;
        compilerOptions?: Record<string, unknown>;
      };
      expect(tsconfig.extends).toBe("@whenture/config/tsconfig.base.json");
      expect(tsconfig.compilerOptions).toBeUndefined();
      const base = JSON.parse(readRepoFile("packages/config/tsconfig.base.json")) as {
        compilerOptions: Record<string, unknown>;
      };
      expect(base.compilerOptions).toMatchObject({
        strict: true,
        erasableSyntaxOnly: true,
        verbatimModuleSyntax: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        module: "nodenext",
      });
    });

    it("uses string unions, not enums or namespaces, and no any", () => {
      for (const file of sourceFiles()) {
        const source = readFileSync(join(srcDir, file), "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/\/\/.*$/gm, "");
        expect(source, file).not.toMatch(/\b(?:const\s+)?enum\s+\w+\s*\{/);
        expect(source, file).not.toMatch(/\bnamespace\s+\w+/);
        expect(source, file).not.toMatch(/(?::|\bas|<)\s*any\b/);
      }
    });

    it("finds the source files", () => {
      expect(sourceFiles()).toEqual([
        "budget.ts",
        "cost-categories.ts",
        "index.ts",
        "local-instants.ts",
        "map-links.ts",
        "permissions.ts",
        "sort-keys.ts",
        "walking-estimate.ts",
      ]);
    });

    it("src holds source files only, so nothing escapes the scan", () => {
      const files = readdirSync(srcDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
      expect(files.filter((name) => !isSourceFile(name))).toEqual([]);
    });

    it.each(sourceFiles())("%s imports no database, adapter, vendor SDK or Node I/O", (file) => {
      expect(violations(readFileSync(join(srcDir, file), "utf8"), file)).toEqual([]);
    });

    describe("the import check rejects", () => {
      it.each([
        ["node:fs", "import { readFileSync } from 'node:fs';"],
        ["fs", "import fs from 'fs';"],
        ["node:fs/promises", "import { readFile } from 'node:fs/promises';"],
        ["node:net", "import net from 'node:net';"],
        ["node:http", "import http from 'node:http';"],
        ["node:child_process", "import { exec } from 'node:child_process';"],
        ["dynamic node:fs", "const fs = await import('node:fs');"],
        ["require of node:http", "const http = require('node:http');"],
        ["re-export of node:fs", "export * from 'node:fs';"],
        ["@whenture/db", "import { schema } from '@whenture/db';"],
        ["@whenture/db subpath", "import { document } from '@whenture/db/schema';"],
        ["@whenture/adapters", "import { s3 } from '@whenture/adapters';"],
        ["@whenture/adapters subpath", "import { s3 } from '@whenture/adapters/s3';"],
        ["vendor SDK", "import * as Sentry from '@sentry/node';"],
        ["vendor SDK, type only", "import type { S3Client } from '@aws-sdk/client-s3';"],
        ["relative path into db", "import { x } from '../../db/src/schema.ts';"],
        ["global fetch", "await fetch('https://example.com');"],
        ["globalThis.fetch", "await globalThis.fetch('https://example.com');"],
        ["comment between from and the specifier", 'import fs from /* c */ "node:fs";'],
        ["line comment before the specifier", 'import fs from // c\n  "node:fs";'],
        ["dynamic import with a template literal", "const net = await import(`node:net`);"],
        [
          "dynamic import with a computed specifier",
          ["const m = await import(`node:$", "{name}`);"].join(""),
        ],
        ["dynamic import of a variable", "const m = await import(name);"],
        ["require with a template literal", "const fs = require(`node:fs`);"],
        ["named re-export", "export { readFileSync } from 'node:fs';"],
        ["import type of a vendor SDK", "type C = typeof import('@aws-sdk/client-s3');"],
        ["import = require", "import fs = require('node:fs');"],
        ["node:module (createRequire)", "import { createRequire } from 'node:module';"],
        ["module.require", 'const fs = module.require("node:fs");'],
        ["module.require with a template literal", "const fs = module.require(`node:fs`);"],
        ["module.require with a computed specifier", "const m = module.require(name);"],
        ["process.getBuiltinModule", 'const fs = process.getBuiltinModule("node:fs");'],
        ["process.getBuiltinModule, bare name", "const fs = process.getBuiltinModule(`fs`);"],
        [
          "globalThis.process.getBuiltinModule",
          'const fs = globalThis.process.getBuiltinModule("node:fs");',
        ],
        ["process['getBuiltinModule']", "const fs = process['getBuiltinModule']('node:net');"],
        ["process.getBuiltinModule with a computed specifier", "process.getBuiltinModule(name);"],
        ["globalThis.require", "const fs = globalThis.require('node:fs');"],
      ])("%s", (_label, source) => {
        expect(violations(source)).not.toEqual([]);
      });

      it("a .mts file importing node:net", () => {
        expect(violations('import net from "node:net";', "evil.mts")).not.toEqual([]);
      });

      it("module.require in a CommonJS file", () => {
        expect(violations('const fs = module.require("node:fs");', "evil.cjs")).not.toEqual([]);
      });

      it("process.getBuiltinModule in a plain ESM file", () => {
        expect(
          violations('const fs = process.getBuiltinModule("node:fs");', "evil.mjs"),
        ).not.toEqual([]);
      });

      it.each([...SOURCE_EXTENSIONS])("a %s file is scanned and checked", (extension) => {
        expect(isSourceFile(`x${extension}`)).toBe(true);
        const source = extension.endsWith("js")
          ? 'const fs = require("node:fs");'
          : 'import fs from "node:fs";';
        expect(violations(source, `x${extension}`)).not.toEqual([]);
      });

      it("but accepts zod and sibling modules", () => {
        expect(
          violations("import { z } from 'zod';\nexport * from './permissions.ts';", "index.ts"),
        ).toEqual([]);
      });
    });

    describe("the identifier ban rejects a free reference to a runtime global", () => {
      it.each([
        [
          "global.process.getBuiltinModule",
          'global.process.getBuiltinModule("node:fs");',
          "global",
        ],
        [
          "globalThis['process']",
          'globalThis["process"].getBuiltinModule("node:fs");',
          "globalThis",
        ],
        ["an alias of process", "const p = process;\np.getBuiltinModule('node:fs');", "process"],
        ["new Function", 'const f = new Function("return 1");', "Function"],
        [
          "an aliased globalThis",
          "const g = globalThis;\ng.fetch('https://example.com');",
          "globalThis",
        ],
        ["bare fetch", "await fetch('https://example.com');", "fetch"],
        ["self", "self.fetch('https://example.com');", "self"],
        ["window", "window.fetch('https://example.com');", "window"],
        ["eval", "eval('1');", "eval"],
        ["Buffer", "Buffer.from('x');", "Buffer"],
        ["__dirname", "const here = __dirname;", "__dirname"],
        ["__filename", "const here = __filename;", "__filename"],
        ["exports", "exports.x = 1;", "exports"],
        ["XMLHttpRequest", "new XMLHttpRequest();", "XMLHttpRequest"],
        ["WebSocket", "new WebSocket('wss://example.com');", "WebSocket"],
        ["require passed as a value", "const load = require;", "require"],
        ["module passed as a value", "const m = module;", "module"],
        ["typeof process", "const node = typeof process !== 'undefined';", "process"],
        ["a shorthand property", "const env = { process };", "process"],
        ["a re-export of a global", "export { process };", "process"],
        ["a default export of a global", "export default globalThis;", "globalThis"],
        ["a parameter default", "function f(p = process) { return p; }", "process"],
        [
          "a parameter default the body shadows",
          "function f(p = process) { const process = 1; return p + process; }",
          "process",
        ],
        ["a declare const", "declare const process: { env: object };\nprocess.env;", "process"],
        [
          "an outer use next to an inner shadow",
          "function f() { const module = 1; return module; }\nmodule.require('node:fs');",
          "module",
        ],
        [
          "a block-scoped declaration used outside its block",
          "{ const fetch = () => 1; }\nfetch('https://example.com');",
          "fetch",
        ],
        [
          "a var inside a static block used outside it",
          "class A { static { var process = 1; } }\nprocess.env;",
          "process",
        ],
        ["an assignment to a global", "globalThis.x = 1;", "globalThis"],
        ["import = of a global", "import p = globalThis.process;", "globalThis"],
      ])("%s", (_label, source, name) => {
        expect(violations(source)).toContain(`banned global ${name}`);
      });

      it.each([
        ["export type { x }", "type Buffer = string;\nexport type { Buffer };"],
        ["export { type x }", "type Buffer = string;\nexport { type Buffer };"],
      ])("but accepts a type-only export: %s", (_label, source) => {
        expect(violations(source)).toEqual([]);
      });

      it("and still rejects a value exported next to a type", () => {
        expect(violations("type Buffer = string;\nexport { type Buffer, process };")).toEqual([
          "banned global process",
        ]);
      });

      it("but accepts a local variable named module", () => {
        expect(
          violations("const module = { name: 'core' };\nexport const name = module.name;"),
        ).toEqual([]);
      });

      it("and accepts property names, parameters and hoisted declarations with those names", () => {
        const source = [
          "const config = { process: 1, fetch: 2, global: 3 };",
          "export const total = config.process + config.fetch + config['global'];",
          "export function load(read: (id: string) => unknown, module: string, exports = module) {",
          "  return read(module + exports);",
          "}",
          "export function run() { return fetch(); }",
          "function fetch() { return self; }",
          "var self = 1;",
          "type Env = typeof process;",
          "export type { Env };",
          "label: for (const window of [1]) { if (window) break label; }",
        ].join("\n");
        expect(violations(source)).toEqual([]);
      });
    });

    it("is in the workspace and the lockfile", () => {
      expect(readRepoFile("pnpm-workspace.yaml")).toMatch(/^\s*-\s*packages\/\*\s*$/m);
      expect(readRepoFile("pnpm-lock.yaml")).toMatch(/^ {2}packages\/core:$/m);
    });

    it("runs in pnpm lint, pnpm check and pnpm test", () => {
      const root = JSON.parse(readRepoFile("package.json")) as { scripts: Record<string, string> };
      expect(root.scripts.lint).toContain("biome check .");
      expect(root.scripts.lint).toContain("turbo run lint");
      expect(root.scripts.check).toBe("turbo run check");
      expect(root.scripts.test).toBe("turbo run test");
      const biome = JSON.parse(readRepoFile("biome.json")) as { files: { includes: string[] } };
      expect(biome.files.includes).toContain("**/*.ts");
      expect(biome.files.includes).toContain("**/*.json");
      for (const pattern of biome.files.includes) {
        expect(pattern).not.toMatch(/^!(?:\*\*\/)?packages\/(?:core|fixtures)/);
      }
    });

    it("runs in the CI ts job, with the history the diff-scope check needs", () => {
      const job = ciJob("ts");
      expect(job).toContain("pnpm exec biome check .");
      expect(job).toContain("pnpm exec turbo run lint check test");
      expect(job).toMatch(/uses: actions\/checkout@v\d+\n\s+with:\n\s+fetch-depth: 0\n/);
    });
  });

  describe("decision result contract", () => {
    it("an allowed decision is exactly { allowed: true }", () => {
      const decision = decide(memberOf("admin"), "plan.edit", { tripId: "trip-a" });
      expect(decision).toStrictEqual(ALLOW);
      expect(Object.keys(decision)).toEqual(["allowed"]);
    });

    it("a denial is exactly { allowed: false, reason }", () => {
      const denied = decide(memberOf("viewer"), "plan.edit", { tripId: "trip-a" });
      expect(denied).toStrictEqual(DENY);
      expect(Object.keys(denied).sort()).toEqual(["allowed", "reason"]);
      const unknown = decide(memberOf("admin"), "plan.delete", { tripId: "trip-a" });
      expect(unknown).toStrictEqual(UNKNOWN);
      expect(Object.keys(unknown).sort()).toEqual(["allowed", "reason"]);
    });

    it("the reasons are exactly unknown_action and no_applicable_allow_rule", () => {
      expect([...DENY_REASONS]).toEqual(["unknown_action", "no_applicable_allow_rule"]);
    });

    it("decisions are frozen, so a caller cannot change a shared result", () => {
      expect(Object.isFrozen(decide(memberOf("admin"), "plan.edit", { tripId: "trip-a" }))).toBe(
        true,
      );
      expect(Object.isFrozen(decide(nobody(), "plan.edit", { tripId: "trip-a" }))).toBe(true);
      expect(Object.isFrozen(decide(nobody(), "nope", { tripId: "trip-a" }))).toBe(true);
    });

    it.each([
      "",
      "trip.edit",
      "TRIP.VIEW",
      " trip.view",
      "trip.view ",
      "trip",
      "document.*",
      "*",
      "__proto__",
      "constructor",
      "toString",
      "hasOwnProperty",
      "valueOf",
    ])("unknown_action for %j, even for an admin who is also the owner", (action) => {
      const actor = memberOf("admin");
      expect(decide(actor, action, { tripId: "trip-a", userId: "u-me" })).toStrictEqual(UNKNOWN);
      expect(decide(linkTo(), action, { tripId: "trip-a" })).toStrictEqual(UNKNOWN);
    });

    it.each([...ACTIONS])(
      "%s with no credentials and a foreign target is no_applicable_allow_rule",
      (action) => {
        expect(
          decide(nobody(null), action, {
            tripId: "trip-a",
            userId: "u-other",
            ownerUserId: "u-other",
            kind: "ticket",
            sensitivity: "normal",
          }),
        ).toStrictEqual(DENY);
      },
    );

    it("every fixture result has one of the three shapes", () => {
      for (const c of cases) {
        const result = decide(c.actor, c.action, c.target);
        expect([ALLOW, DENY, UNKNOWN], c.name).toContainEqual(result);
        if (!result.allowed && result.reason === "unknown_action") {
          expect(ACTIONS as readonly string[], c.name).not.toContain(c.action);
        }
      }
    });
  });

  describe("default denial and credential matching", () => {
    it.each(["owner", "ADMIN", "Admin", "", "superadmin", "__proto__", "constructor", "co-admin"])(
      "an unknown role %j on the target trip grants nothing",
      (role) => {
        for (const action of ACTIONS) {
          const target: Target =
            action === "document.view"
              ? { tripId: "trip-a", ownerUserId: null, kind: "ticket", sensitivity: "normal" }
              : { tripId: "trip-a", userId: "u-other" };
          expect(decide(memberOf(role), action, target), action).toStrictEqual(DENY);
        }
        expect(
          decide(memberOf(role), "attendance.set", { tripId: "trip-a", userId: "u-me" }),
        ).toStrictEqual(DENY);
      },
    );

    it.each([...ROLES])("a %s membership of another trip grants nothing on this trip", (role) => {
      for (const action of ACTIONS) {
        const target: Target =
          action === "document.view"
            ? { tripId: "trip-a", ownerUserId: null, kind: "ticket", sensitivity: "normal" }
            : { tripId: "trip-a", userId: "u-other" };
        expect(decide(memberOf(role, "trip-b"), action, target), action).toStrictEqual(DENY);
      }
    });

    it("a share link for another trip grants nothing on this trip", () => {
      for (const action of ACTIONS) {
        expect(decide(linkTo("trip-b"), action, { tripId: "trip-a" }), action).toStrictEqual(DENY);
      }
    });

    it("membership and share-link grants never match a null target trip", () => {
      for (const action of ACTIONS) {
        const target: Target =
          action === "document.view"
            ? { tripId: null, ownerUserId: null, kind: "ticket", sensitivity: "normal" }
            : { tripId: null, userId: "u-other" };
        expect(decide(memberOf("admin"), action, target), action).toStrictEqual(DENY);
        expect(decide(linkTo(), action, target), action).toStrictEqual(DENY);
      }
    });

    it("empty ids never match", () => {
      expect(decide(memberOf("admin", ""), "plan.edit", { tripId: "" })).toStrictEqual(DENY);
      expect(decide(linkTo(""), "trip.view", { tripId: "" })).toStrictEqual(DENY);
      expect(decide(nobody(""), "preferences.view", { tripId: null, userId: "" })).toStrictEqual(
        DENY,
      );
    });

    it("membership and share-link grants are evaluated independently", () => {
      const both = (membershipTrip: string, role: string, linkTrip: string): Actor => ({
        userId: "u-me",
        membership: { tripId: membershipTrip, role },
        shareLink: { tripId: linkTrip },
      });
      const trip: Target = { tripId: "trip-a" };
      expect(decide(both("trip-b", "admin", "trip-a"), "trip.view", trip)).toStrictEqual(ALLOW);
      expect(decide(both("trip-a", "viewer", "trip-b"), "trip.view", trip)).toStrictEqual(ALLOW);
      expect(decide(both("trip-a", "owner", "trip-a"), "trip.view", trip)).toStrictEqual(ALLOW);
      // A share link never lifts a viewer, or an admin of another trip, to a write.
      for (const action of WRITE_ACTIONS) {
        const target: Target = { tripId: "trip-a", userId: "u-me" };
        expect(decide(both("trip-a", "viewer", "trip-a"), action, target), action).toStrictEqual(
          DENY,
        );
        expect(decide(both("trip-b", "admin", "trip-a"), action, target), action).toStrictEqual(
          DENY,
        );
      }
    });

    it("ownership and self grants need no trip credential and accept a null target trip", () => {
      const me = nobody("u-me");
      for (const action of ["dietary.view", "preferences.view", "settings.view"] as const) {
        expect(decide(me, action, { tripId: null, userId: "u-me" }), action).toStrictEqual(ALLOW);
      }
      for (const sensitivity of SENSITIVITIES) {
        expect(
          decide(me, "document.view", {
            tripId: null,
            ownerUserId: "u-me",
            kind: "passport",
            sensitivity,
          }),
        ).toStrictEqual(ALLOW);
      }
    });

    it("self grants need a signed-in actor: null never equals null", () => {
      const anon = nobody(null);
      for (const action of SELF_ACCESS_ACTIONS) {
        expect(
          decide(anon, action, { tripId: null, userId: null, ownerUserId: null }),
          action,
        ).toStrictEqual(DENY);
        expect(decide(anon, action, { tripId: null }), action).toStrictEqual(DENY);
      }
    });

    it.each([null, ""])("a membership held by user id %j grants nothing", (userId) => {
      for (const role of ROLES) {
        for (const action of ACTIONS) {
          const target: Target =
            action === "document.view"
              ? {
                  tripId: "trip-a",
                  ownerUserId: "u-other",
                  kind: "passport",
                  sensitivity: "sensitive",
                }
              : { tripId: "trip-a", userId: "u-other" };
          expect(
            decide(memberOf(role, "trip-a", userId), action, target),
            `${role} ${action}`,
          ).toStrictEqual(DENY);
        }
        const sharedDoc: Target = {
          tripId: "trip-a",
          ownerUserId: null,
          kind: "ticket",
          sensitivity: "normal",
        };
        expect(
          decide(memberOf(role, "trip-a", userId), "document.view", sharedDoc),
          role,
        ).toStrictEqual(DENY);
      }
    });

    it("an anonymous actor with a membership still gets trip.view through a matching share link", () => {
      const actor: Actor = {
        userId: null,
        membership: { tripId: "trip-a", role: "admin" },
        shareLink: { tripId: "trip-a" },
      };
      expect(decide(actor, "trip.view", { tripId: "trip-a" })).toStrictEqual(ALLOW);
      for (const action of WRITE_ACTIONS) {
        expect(
          decide(actor, action, { tripId: "trip-a", userId: "u-other" }),
          action,
        ).toStrictEqual(DENY);
      }
    });

    it("the role union matches the database trip_role enum", () => {
      expect(dbEnum("trip_role")).toEqual([...ROLES]);
    });
  });

  describe("permission rules", () => {
    it.each(cases.map((c): [string, LoadedCase] => [c.name, c]))("%s", (_name, c) => {
      expect(decide(c.actor, c.action, c.target)).toStrictEqual(c.expected);
    });

    type Who = Role | "share_link" | "nonmember";
    const WHO: readonly Who[] = [...ROLES, "share_link", "nonmember"];
    const actorFor = (who: Who): Actor =>
      who === "share_link" ? linkTo() : who === "nonmember" ? nobody("u-me") : memberOf(who);

    // The AC4 table, written out by hand. Columns: admin, co_admin, traveler, viewer, share link
    // (anonymous), nonmember. Members and the nonmember are all user u-me.
    const ROW_RULES: Record<string, { action: Action; target: Target; allow: string }> = {
      "trip.view": { action: "trip.view", target: { tripId: "trip-a" }, allow: "111110" },
      "plan.edit": { action: "plan.edit", target: { tripId: "trip-a" }, allow: "110000" },
      "suggestion.decide": {
        action: "suggestion.decide",
        target: { tripId: "trip-a" },
        allow: "110000",
      },
      "suggestion.create": {
        action: "suggestion.create",
        target: { tripId: "trip-a" },
        allow: "111000",
      },
      "comment.create": {
        action: "comment.create",
        target: { tripId: "trip-a" },
        allow: "111000",
      },
      "attendance.set, own": {
        action: "attendance.set",
        target: { tripId: "trip-a", userId: "u-me" },
        allow: "111000",
      },
      "attendance.set, someone else's": {
        action: "attendance.set",
        target: { tripId: "trip-a", userId: "u-other" },
        allow: "000000",
      },
      "members.manage": {
        action: "members.manage",
        target: { tripId: "trip-a" },
        allow: "110000",
      },
      "dietary.view, own": {
        action: "dietary.view",
        target: { tripId: "trip-a", userId: "u-me" },
        allow: "111101",
      },
      "dietary.view, another member of the shared trip": {
        action: "dietary.view",
        target: { tripId: "trip-a", userId: "u-other" },
        allow: "110000",
      },
      "dietary.view, another user with no shared trip": {
        action: "dietary.view",
        target: { tripId: null, userId: "u-other" },
        allow: "000000",
      },
      "preferences.view, own": {
        action: "preferences.view",
        target: { tripId: null, userId: "u-me" },
        allow: "111101",
      },
      "preferences.view, another member's": {
        action: "preferences.view",
        target: { tripId: "trip-a", userId: "u-other" },
        allow: "000000",
      },
      "settings.view, own": {
        action: "settings.view",
        target: { tripId: null, userId: "u-me" },
        allow: "111101",
      },
      "settings.view, another member's": {
        action: "settings.view",
        target: { tripId: "trip-a", userId: "u-other" },
        allow: "000000",
      },
    };

    it("the role table covers every action except document.view", () => {
      const covered = new Set(Object.values(ROW_RULES).map((r) => r.action));
      expect([...ACTIONS].filter((a) => !covered.has(a))).toEqual(["document.view"]);
    });

    for (const [label, rule] of Object.entries(ROW_RULES)) {
      it.each(WHO.map((who, i): [Who, boolean] => [who, rule.allow[i] === "1"]))(
        `${label}: %s allowed is %s`,
        (who, allowed) => {
          expect(decide(actorFor(who), rule.action, rule.target)).toStrictEqual(
            allowed ? ALLOW : DENY,
          );
        },
      );
    }

    // Documents. Variants: kind and sensitivity, then whose document it is. Columns as above.
    type Owner = "trip-shared" | "own" | "another user's";
    const DOC_KINDS = [
      { label: "ticket, normal", kind: "ticket", sensitivity: "normal" },
      { label: "insurance, sensitive", kind: "insurance", sensitivity: "sensitive" },
      { label: "passport, sensitive", kind: "passport", sensitivity: "sensitive" },
      { label: "passport, normal", kind: "passport", sensitivity: "normal" },
      { label: "visa, normal", kind: "visa", sensitivity: "normal" },
    ] as const;
    const NORMAL_DOC: Record<Owner, string> = {
      "trip-shared": "111100",
      own: "111101",
      "another user's": "000000",
    };
    const SENSITIVE_DOC: Record<Owner, string> = {
      "trip-shared": "110000",
      own: "111101",
      "another user's": "110000",
    };
    const ownerId: Record<Owner, string | null> = {
      "trip-shared": null,
      own: "u-me",
      "another user's": "u-other",
    };

    for (const docKind of DOC_KINDS) {
      const table = docKind.label === "ticket, normal" ? NORMAL_DOC : SENSITIVE_DOC;
      for (const owner of Object.keys(table) as Owner[]) {
        it.each(WHO.map((who, i): [Who, boolean] => [who, table[owner][i] === "1"]))(
          `document.view, ${docKind.label}, ${owner}, on its trip: %s allowed is %s`,
          (who, allowed) => {
            const target: Target = {
              tripId: "trip-a",
              ownerUserId: ownerId[owner],
              kind: docKind.kind,
              sensitivity: docKind.sensitivity,
            };
            expect(decide(actorFor(who), "document.view", target)).toStrictEqual(
              allowed ? ALLOW : DENY,
            );
          },
        );
        it.each(WHO.map((who): [Who, boolean] => [who, owner === "own" && who !== "share_link"]))(
          `document.view, ${docKind.label}, ${owner}, null trip: %s allowed is %s`,
          (who, allowed) => {
            const target: Target = {
              tripId: null,
              ownerUserId: ownerId[owner],
              kind: docKind.kind,
              sensitivity: docKind.sensitivity,
            };
            expect(decide(actorFor(who), "document.view", target)).toStrictEqual(
              allowed ? ALLOW : DENY,
            );
          },
        );
      }
    }

    // Unclassified documents (missing or unknown kind or sensitivity): no membership grant, so
    // only the owner. Columns as above.
    const UNCLASSIFIED_DOC: Record<Owner, string> = {
      "trip-shared": "000000",
      own: "111101",
      "another user's": "000000",
    };
    const UNCLASSIFIED_KINDS = [
      { label: "no kind or sensitivity", metadata: {} },
      { label: "ticket, no sensitivity", metadata: { kind: "ticket" } },
      { label: "ticket, unknown sensitivity", metadata: { kind: "ticket", sensitivity: "public" } },
      { label: "unknown kind, normal", metadata: { kind: "id_card", sensitivity: "normal" } },
    ] as const;
    for (const docKind of UNCLASSIFIED_KINDS) {
      for (const owner of Object.keys(UNCLASSIFIED_DOC) as Owner[]) {
        it.each(WHO.map((who, i): [Who, boolean] => [who, UNCLASSIFIED_DOC[owner][i] === "1"]))(
          `document.view, unclassified (${docKind.label}), ${owner}, on its trip: %s allowed is %s`,
          (who, allowed) => {
            const target: Target = {
              tripId: "trip-a",
              ownerUserId: ownerId[owner],
              ...docKind.metadata,
            };
            expect(decide(actorFor(who), "document.view", target)).toStrictEqual(
              allowed ? ALLOW : DENY,
            );
          },
        );
      }
    }

    it.each([...DOCUMENT_KINDS])("trip.view never covers a %s document row", (kind) => {
      for (const sensitivity of SENSITIVITIES) {
        for (const ownerUserId of [null, "u-me"]) {
          const target: Target = { tripId: "trip-a", ownerUserId, kind, sensitivity };
          expect(decide(memberOf("admin"), "trip.view", target)).toStrictEqual(DENY);
          expect(decide(linkTo(), "trip.view", target)).toStrictEqual(DENY);
        }
      }
    });
  });

  describe("sync helper exports", () => {
    it("SENSITIVE_DOCUMENT_ROLES is admin and co_admin, frozen", () => {
      expect([...SENSITIVE_DOCUMENT_ROLES]).toEqual(["admin", "co_admin"]);
      expect(Object.isFrozen(SENSITIVE_DOCUMENT_ROLES)).toBe(true);
    });

    it("both are exported from @whenture/core and @whenture/core/permissions", () => {
      expect(coreIndex.SENSITIVE_DOCUMENT_ROLES).toBe(SENSITIVE_DOCUMENT_ROLES);
      expect(coreIndex.isSensitiveDocument).toBe(isSensitiveDocument);
      expect(coreIndex.decide).toBe(decide);
      expect(coreIndex.classifyDocument).toBe(classifyDocument);
    });

    it.each(
      DOCUMENT_KINDS.flatMap((kind) =>
        SENSITIVITIES.map((sensitivity): [string, string, boolean] => [
          kind,
          sensitivity,
          kind === "passport" || kind === "visa" || sensitivity === "sensitive",
        ]),
      ),
    )("isSensitiveDocument({ kind: %s, sensitivity: %s }) is %s", (kind, sensitivity, want) => {
      expect(isSensitiveDocument({ kind, sensitivity })).toBe(want);
    });

    it("an unknown kind or sensitivity is unclassified: neither sensitive nor normal", () => {
      for (const document of [
        { kind: "id_card", sensitivity: "normal" },
        { kind: "ticket", sensitivity: "public" },
        { kind: "ticket", sensitivity: "" },
        { kind: "", sensitivity: "normal" },
        { kind: "id_card", sensitivity: "secret" },
      ]) {
        expect(isSensitiveDocument(document), JSON.stringify(document)).toBe(false);
        expect(classifyDocument(document), JSON.stringify(document)).toBe("unclassified");
      }
      expect(classifyDocument({})).toBe("unclassified");
      expect(classifyDocument({ kind: "ticket" })).toBe("unclassified");
      expect(classifyDocument({ sensitivity: "normal" })).toBe("unclassified");
    });

    it("explicit sensitivity, or kind passport or visa, is sensitive even with other unknowns", () => {
      expect(isSensitiveDocument({ kind: "id_card", sensitivity: "sensitive" })).toBe(true);
      expect(isSensitiveDocument({ kind: "passport", sensitivity: "public" })).toBe(true);
      expect(isSensitiveDocument({ kind: "visa", sensitivity: "" })).toBe(true);
      expect(classifyDocument({ kind: "passport" })).toBe("sensitive");
      expect(classifyDocument({ sensitivity: "sensitive" })).toBe("sensitive");
    });

    it.each(
      DOCUMENT_KINDS.flatMap((kind) =>
        SENSITIVITIES.map((sensitivity): [string, string, DocumentClass] => [
          kind,
          sensitivity,
          kind === "passport" || kind === "visa" || sensitivity === "sensitive"
            ? "sensitive"
            : "normal",
        ]),
      ),
    )("classifyDocument({ kind: %s, sensitivity: %s }) is %s", (kind, sensitivity, want) => {
      expect(classifyDocument({ kind, sensitivity })).toBe(want);
    });

    it("an unclassified document someone else owns is never shown to an admin", () => {
      for (const metadata of [
        {},
        { kind: "ticket" },
        { kind: "ticket", sensitivity: "public" },
        { kind: "id_card", sensitivity: "normal" },
      ]) {
        const target: Target = { tripId: "trip-a", ownerUserId: "u-other", ...metadata };
        for (const role of SENSITIVE_DOCUMENT_ROLES) {
          expect(
            decide(memberOf(role), "document.view", target),
            JSON.stringify(target),
          ).toStrictEqual(DENY);
        }
        expect(decide(nobody("u-other"), "document.view", target)).toStrictEqual(ALLOW);
      }
    });

    it("an unclassified trip-shared document is shown to no member, whatever the role", () => {
      for (const metadata of [
        {},
        { kind: "ticket" },
        { sensitivity: "normal" },
        { kind: "ticket", sensitivity: "public" },
        { kind: "id_card", sensitivity: "normal" },
      ]) {
        const target: Target = { tripId: "trip-a", ownerUserId: null, ...metadata };
        for (const role of ROLES) {
          expect(
            decide(memberOf(role), "document.view", target),
            `${role} ${JSON.stringify(target)}`,
          ).toStrictEqual(DENY);
        }
      }
    });

    it("decide shows another user's sensitive document to exactly SENSITIVE_DOCUMENT_ROLES", () => {
      const target: Target = {
        tripId: "trip-a",
        ownerUserId: "u-other",
        kind: "visa",
        sensitivity: "sensitive",
      };
      const allowedRoles = ROLES.filter(
        (role) => decide(memberOf(role), "document.view", target).allowed,
      );
      expect(allowedRoles).toEqual([...SENSITIVE_DOCUMENT_ROLES]);
    });

    it("the kinds and sensitivities match the database enums", () => {
      expect(dbEnum("document_kind")).toEqual([...DOCUMENT_KINDS]);
      expect(dbEnum("sensitivity")).toEqual([...SENSITIVITIES]);
    });
  });

  describe("shared fixture contract", () => {
    it.each(fixtureFiles())("%s is valid JSON matching the case schema", (file) => {
      const raw: unknown = JSON.parse(readFileSync(join(fixturesDir, file), "utf8"));
      expect(permissionFileSchema.safeParse(raw).success).toBe(true);
    });

    it("the schema rejects malformed cases", () => {
      const good = cases[0];
      expect(good).toBeDefined();
      const bad: unknown[] = [
        [],
        [{ ...good, name: "" }],
        [{ ...good, extra: true }],
        [{ ...good, expected: { allowed: false } }],
        [{ ...good, expected: { allowed: false, reason: "forbidden" } }],
        [{ ...good, expected: { allowed: true, reason: "unknown_action" } }],
        [{ ...good, actor: { userId: "u-x", membership: null } }],
        [{ ...good, target: {} }],
      ];
      for (const value of bad) expect(permissionFileSchema.safeParse(value).success).toBe(false);
    });

    it("the directory holds JSON only", () => {
      expect(readdirSync(fixturesDir).filter((name) => !name.endsWith(".json"))).toEqual([]);
    });

    it("every case name is unique", () => {
      const names = cases.map((c) => c.name);
      expect(names.length).toBe(new Set(names).size);
    });

    const has = (label: string, test: (c: PermissionCase) => boolean) => {
      it(`includes ${label}`, () => {
        expect(cases.some(test)).toBe(true);
      });
    };

    for (const action of ACTIONS) {
      has(`an allowed ${action} case`, (c) => c.action === action && isAllowed(c));
      has(`a denied ${action} case`, (c) => c.action === action && isDenied(c));
    }
    has(
      "an admin of trip A acting on trip B",
      (c) =>
        roleOf(c) === "admin" &&
        c.actor.membership?.tripId === "trip-a" &&
        c.target.tripId === "trip-b" &&
        c.actor.shareLink === null &&
        isDenied(c),
    );
    has(
      "a nonmember",
      (c) => noCredentials(c) && c.actor.userId !== null && c.action === "trip.view" && isDenied(c),
    );
    for (const action of WRITE_ACTIONS) {
      has(
        `${action} attempted by a viewer`,
        (c) =>
          c.action === action &&
          roleOf(c) === "viewer" &&
          c.actor.membership?.tripId === c.target.tripId &&
          isDenied(c),
      );
      has(
        `${action} attempted by a share link`,
        (c) =>
          c.action === action &&
          c.actor.membership === null &&
          c.actor.shareLink?.tripId === c.target.tripId &&
          isDenied(c),
      );
    }
    has(
      "a share link for another trip",
      (c) =>
        c.action === "trip.view" &&
        c.actor.membership === null &&
        c.actor.shareLink !== null &&
        c.actor.shareLink.tripId !== c.target.tripId &&
        isDenied(c),
    );
    has(
      "setting someone else's attendance",
      (c) =>
        c.action === "attendance.set" &&
        c.actor.membership?.tripId === c.target.tripId &&
        typeof c.target.userId === "string" &&
        c.target.userId !== c.actor.userId &&
        isDenied(c),
    );
    has(
      "reading someone else's preferences",
      (c) =>
        c.action === "preferences.view" &&
        typeof c.actor.userId === "string" &&
        typeof c.target.userId === "string" &&
        c.target.userId !== c.actor.userId &&
        isDenied(c),
    );
    has(
      "a sensitive document for its owner",
      (c) => sensitiveDocFor(c) && c.actor.userId === c.target.ownerUserId && isAllowed(c),
    );
    for (const role of ["admin", "co_admin"] as const) {
      has(
        `a sensitive document for an ${role}`,
        (c) =>
          sensitiveDocFor(c) &&
          roleOf(c) === role &&
          c.actor.membership?.tripId === c.target.tripId &&
          c.actor.userId !== c.target.ownerUserId &&
          isAllowed(c),
      );
    }
    for (const role of ["traveler", "viewer"] as const) {
      has(
        `a sensitive document for a ${role}`,
        (c) =>
          sensitiveDocFor(c) &&
          roleOf(c) === role &&
          c.actor.membership?.tripId === c.target.tripId &&
          c.actor.userId !== c.target.ownerUserId &&
          isDenied(c),
      );
    }
    has(
      "a sensitive document for a share link",
      (c) =>
        sensitiveDocFor(c) &&
        c.actor.membership === null &&
        c.actor.shareLink?.tripId === c.target.tripId &&
        isDenied(c),
    );
    has(
      "a sensitive document for a nonmember",
      (c) =>
        sensitiveDocFor(c) &&
        noCredentials(c) &&
        c.actor.userId !== null &&
        c.actor.userId !== c.target.ownerUserId &&
        isDenied(c),
    );
    for (const kind of ["passport", "visa"] as const) {
      has(
        `a ${kind} with sensitivity normal denied to a traveler`,
        (c) =>
          c.action === "document.view" &&
          c.target.kind === kind &&
          c.target.sensitivity === "normal" &&
          roleOf(c) === "traveler" &&
          c.actor.membership?.tripId === c.target.tripId &&
          c.actor.userId !== c.target.ownerUserId &&
          isDenied(c),
      );
    }
    has(
      "an owner reading their personal document with a null trip",
      (c) =>
        c.action === "document.view" &&
        c.target.tripId === null &&
        typeof c.target.ownerUserId === "string" &&
        c.actor.userId === c.target.ownerUserId &&
        !isSensitiveCase(c) &&
        isAllowed(c),
    );
    has(
      "an owner whose only membership is in an unrelated trip",
      (c) =>
        c.action === "document.view" &&
        c.actor.userId === c.target.ownerUserId &&
        c.actor.membership !== null &&
        c.actor.membership.tripId !== c.target.tripId &&
        c.actor.shareLink === null &&
        isAllowed(c),
    );
    has(
      "a matching share link paired with an unrelated membership on trip.view",
      (c) =>
        c.action === "trip.view" &&
        c.actor.shareLink?.tripId === c.target.tripId &&
        c.actor.membership !== null &&
        c.actor.membership.tripId !== c.target.tripId &&
        isAllowed(c),
    );
    has(
      "an anonymous share-link visitor allowed trip.view",
      (c) =>
        c.action === "trip.view" &&
        c.actor.userId === null &&
        c.actor.membership === null &&
        c.actor.shareLink?.tripId === c.target.tripId &&
        isAllowed(c),
    );
    const ownedTicket = (c: PermissionCase, sensitivity: "missing" | "unknown") =>
      c.action === "document.view" &&
      c.target.kind === "ticket" &&
      typeof c.target.ownerUserId === "string" &&
      (sensitivity === "missing"
        ? c.target.sensitivity === undefined
        : c.target.sensitivity !== undefined &&
          !(SENSITIVITIES as readonly string[]).includes(c.target.sensitivity));
    for (const sensitivity of ["missing", "unknown"] as const) {
      has(
        `an owned ticket with ${sensitivity} sensitivity denied to a matching admin`,
        (c) =>
          ownedTicket(c, sensitivity) &&
          roleOf(c) === "admin" &&
          c.actor.membership?.tripId === c.target.tripId &&
          c.actor.userId !== c.target.ownerUserId &&
          isDenied(c),
      );
      has(
        `an owned ticket with ${sensitivity} sensitivity allowed to its owner`,
        (c) =>
          ownedTicket(c, sensitivity) && c.actor.userId === c.target.ownerUserId && isAllowed(c),
      );
    }
    const anonymousAdmin = (c: PermissionCase) =>
      c.actor.userId === null &&
      c.actor.membership?.role === "admin" &&
      c.actor.membership.tripId === c.target.tripId;
    has(
      "an anonymous actor with an admin membership denied plan.edit",
      (c) => anonymousAdmin(c) && c.action === "plan.edit" && isDenied(c),
    );
    has(
      "an anonymous actor with an admin membership denied another user's dietary.view",
      (c) =>
        anonymousAdmin(c) &&
        c.action === "dietary.view" &&
        typeof c.target.userId === "string" &&
        isDenied(c),
    );
    has(
      "an anonymous actor with an admin membership denied a sensitive document",
      (c) => anonymousAdmin(c) && sensitiveDocFor(c) && isDenied(c),
    );
    has(
      "an anonymous actor with an admin membership allowed trip.view through a matching share link",
      (c) =>
        anonymousAdmin(c) &&
        c.action === "trip.view" &&
        c.actor.shareLink?.tripId === c.target.tripId &&
        isAllowed(c),
    );
    for (const action of SELF_ACCESS_ACTIONS) {
      has(
        `an anonymous actor denied ${action}`,
        (c) => c.action === action && c.actor.userId === null && isDenied(c),
      );
    }
    has(
      "dietary.view with a shared trip",
      (c) =>
        c.action === "dietary.view" &&
        c.target.tripId !== null &&
        c.target.userId !== c.actor.userId &&
        c.actor.membership?.tripId === c.target.tripId &&
        isAllowed(c),
    );
    has(
      "dietary.view without a shared trip",
      (c) =>
        c.action === "dietary.view" &&
        c.target.tripId === null &&
        typeof c.target.userId === "string" &&
        c.target.userId !== c.actor.userId &&
        c.actor.membership !== null &&
        isDenied(c),
    );
    has(
      "a matching share link denied document.view on a normal trip-shared document",
      (c) =>
        c.action === "document.view" &&
        c.target.ownerUserId === null &&
        c.target.kind !== undefined &&
        !isSensitiveCase(c) &&
        c.actor.membership === null &&
        c.actor.shareLink?.tripId === c.target.tripId &&
        isDenied(c),
    );
  });

  describe("every action has allow and deny fixtures", () => {
    it("every action in the union has an allowed and a denied fixture", () => {
      expect(actionsMissingCoverage(ACTIONS, cases)).toEqual([]);
    });

    it("the coverage check fails when an action is missing a side", () => {
      const allowOnly = cases.filter((c) => !(c.action === "plan.edit" && !c.expected.allowed));
      expect(actionsMissingCoverage(ACTIONS, allowOnly)).toEqual(["plan.edit"]);
      const denyOnly = cases.filter((c) => !(c.action === "settings.view" && c.expected.allowed));
      expect(actionsMissingCoverage(ACTIONS, denyOnly)).toEqual(["settings.view"]);
    });

    it("unknown_action denials do not count as coverage for a known action", () => {
      const allowedAndUnknown = [
        { action: "trip.view", expected: ALLOW },
        { action: "trip.view", expected: UNKNOWN },
      ] as const;
      expect(actionsMissingCoverage(["trip.view"], allowedAndUnknown)).toEqual(["trip.view"]);
      const allowedAndDenied = [...allowedAndUnknown, { action: "trip.view", expected: DENY }];
      expect(actionsMissingCoverage(["trip.view"], allowedAndDenied)).toEqual([]);
    });
  });

  // The sync rules checks read the standalone YAML on every branch (STU-760 moved them out of the
  // data model doc and out of the branch guard below).
  describe("PowerSync sync rules follow the permission policy", () => {
    const syncRules = readRepoFile(SYNC_RULES_FILE);
    const METADATA =
      "id, trip_id, owner_user_id, booking_id, kind, title, mime, size_bytes, sensitivity, client_encrypted, source, created_at";

    const MEMBER_DOCUMENTS = [
      `SELECT ${METADATA} FROM app.document WHERE trip_id = bucket.trip_id AND owner_user_id IS NULL AND sensitivity = 'normal' AND deleted_at IS NULL`,
    ];

    /** Adds `query` as the first data query of the my_trips bucket. */
    const addMemberQuery = (yaml: string, query: string) =>
      yaml.replace(
        /^( {2}my_trips:\n {4}parameters: .*\n {4}data:)$/m,
        (lines) => `${lines}\n      - ${query}`,
      );

    it("the sync rules give trip members only trip-shared, non-sensitive documents", () => {
      expect(bucketQueries(syncRules, "my_trips", "document")).toEqual(MEMBER_DOCUMENTS);
    });

    it.each([
      "SELECT * from app.document WHERE trip_id = bucket.trip_id",
      "select * FROM   app.document where trip_id = bucket.trip_id",
      'SELECT * FROM "app"."document" WHERE trip_id = bucket.trip_id',
      "SELECT d.* FROM app.trip t join app . document d ON d.trip_id = t.id WHERE t.id = bucket.trip_id",
    ])("the member document check catches an extra query: %s", (query) => {
      const widened = addMemberQuery(syncRules, query);
      expect(widened).not.toBe(syncRules);
      expect(bucketQueries(widened, "my_trips", "document")).toEqual([
        normalise(query),
        ...MEMBER_DOCUMENTS,
      ]);
      expect(bucketQueries(widened, "my_trips", "document")).not.toEqual(MEMBER_DOCUMENTS);
    });

    it("the sync rules give sensitive documents to SENSITIVE_DOCUMENT_ROLES only", () => {
      expect(bucketParameters(syncRules, "my_admin_trips")).toBe(ADMIN_TRIPS_PARAMETERS);
      expect(syncBuckets(syncRules).my_admin_trips?.data.map(normalise)).toEqual([
        `SELECT ${METADATA} FROM app.document WHERE trip_id = bucket.trip_id AND sensitivity = 'sensitive' AND deleted_at IS NULL`,
      ]);
    });

    it("the admin parameter check catches an added role", () => {
      const widened = syncRules.replace(
        /^( {6}AND \(.*)role = 'co_admin'\)$/m,
        "$1role = 'co_admin' OR role = 'traveler')",
      );
      expect(widened).not.toBe(syncRules);
      expect(bucketParameters(widened, "my_admin_trips")).toBe(
        `${ADMIN_TRIPS_PARAMETERS.slice(0, -1)} OR role = 'traveler')`,
      );
      expect(bucketParameters(widened, "my_admin_trips")).not.toBe(ADMIN_TRIPS_PARAMETERS);
    });

    it("the admin parameter check reads YAML continuation lines", () => {
      const widened = syncRules.replace(
        /^( {6}AND \(.*role = 'co_admin'\))$/m,
        "$1\n      OR user_id = request.user_id()",
      );
      expect(widened).not.toBe(syncRules);
      expect(bucketParameters(widened, "my_admin_trips")).toBe(
        `${ADMIN_TRIPS_PARAMETERS} OR user_id = request.user_id()`,
      );
      expect(bucketParameters(widened, "my_admin_trips")).not.toBe(ADMIN_TRIPS_PARAMETERS);
    });

    it("only the expected buckets read documents, preferences and settings, each for its users", () => {
      expect(protectedTableAccess(syncRules)).toEqual(PROTECTED_TABLE_ACCESS);
    });

    it.each([...PROTECTED_TABLES])(
      "the bucket check catches an extra trip bucket that reads app.%s",
      (table) => {
        const widened = syncRules.replace(/^( {2}me:.*)$/m, (line) =>
          [
            "  my_trip_extras:",
            `    parameters: ${MY_TRIPS_PARAMETERS}`,
            "    data:",
            `      - select * from app.${table}`,
            line,
          ].join("\n"),
        );
        expect(widened).not.toBe(syncRules);
        expect(protectedTableAccess(widened)[table]).toEqual({
          ...PROTECTED_TABLE_ACCESS[table],
          my_trip_extras: MY_TRIPS_PARAMETERS,
        });
        expect(protectedTableAccess(widened)).not.toEqual(PROTECTED_TABLE_ACCESS);
      },
    );

    it("the bucket check catches a widened parameter query on a bucket that reads documents", () => {
      const widened = syncRules.replace(
        /^( {4}parameters: SELECT request\.user_id\(\) AS user_id)$/m,
        "    parameters: SELECT user_id FROM app.trip_member",
      );
      expect(widened).not.toBe(syncRules);
      expect(protectedTableAccess(widened)).not.toEqual(PROTECTED_TABLE_ACCESS);
    });

    it("the sync rules keep personal rows to their owner", () => {
      expect(bucketQueries(syncRules, "me", "user_settings")).toEqual([
        "SELECT user_id AS id, user_id, display_name, home_currency, pace, walking_limit_m, food_style, hotel_class, preferred_airlines, earliest_wake, airport_lead_min_intl, appearance, compare_flights, compare_hotels, fx_cushion_bp, inbound_alias, updated_at FROM app.user_settings WHERE user_id = bucket.user_id",
      ]);
      expect(bucketQueries(syncRules, "me", "preference")).toEqual([
        "SELECT id, user_id, key, value, schema_version, source, confidence, updated_at, deleted_at FROM app.preference WHERE user_id = bucket.user_id",
      ]);
      expect(bucketQueries(syncRules, "me", "document")).toEqual([
        `SELECT ${METADATA} FROM app.document WHERE owner_user_id = bucket.user_id AND deleted_at IS NULL`,
      ]);
      for (const table of ["user_settings", "preference"]) {
        for (const bucket of ["my_trips", "my_admin_trips"]) {
          expect(bucketQueries(syncRules, bucket, table), `${table} in ${bucket}`).toEqual([]);
        }
      }
    });
  });
});

/** Values of an `app.enum('<name>', [...])` declaration in the database schema. */
function dbEnum(name: string): string[] {
  const schema = readRepoFile("packages/db/src/schema.ts");
  const match = new RegExp(`app\\.enum\\('${name}',\\s*\\[([^\\]]*)\\]`).exec(schema);
  if (match?.[1] === undefined) throw new Error(`enum ${name} not found`);
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1] ?? "");
}
