import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";

const srcDir = join(import.meta.dirname, "..", "src");

/** Every module specifier in imports, re-exports and dynamic imports. */
function specifiers(source: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1] !== undefined) found.push(match[1]);
    }
  }
  return found;
}

const nodeIo = [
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

/** Why a specifier is forbidden in contracts, or null. `file` is a posix path relative to the package root. */
function forbidden(specifier: string, file = "src/x.ts"): string | null {
  const bare = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
  const root = bare.split("/")[0] ?? "";
  if (nodeIo.includes(root)) return `Node I/O module ${specifier}`;
  if (/^@whenture\/db(\/|$)/.test(specifier)) return `database package ${specifier}`;
  if (specifier.startsWith(".")) {
    const resolved = posix.normalize(posix.join(posix.dirname(file), specifier));
    if (resolved.startsWith("..")) return `relative path leaves the package: ${specifier}`;
  }
  if (/(^|\/)apps\//.test(specifier)) return `apps import ${specifier}`;
  if (/(^|\/)packages\/db(\/|$)/.test(specifier)) return `database path ${specifier}`;
  return null;
}

function usesGlobalFetch(source: string): boolean {
  return /(?<![.\w$])(?:globalThis\.|window\.|self\.)?fetch\s*\(/.test(source);
}

function violations(source: string, file?: string): string[] {
  const out = specifiers(source)
    .map((s) => forbidden(s, file))
    .filter((reason): reason is string => reason !== null);
  if (usesGlobalFetch(source)) out.push("global fetch call");
  return out;
}

describe("contracts-package-isolation", () => {
  const files = readdirSync(srcDir).filter((name) => name.endsWith(".ts"));

  it("finds the production source files", () => {
    expect(files).toContain("index.ts");
  });

  it.each(files)("%s has no forbidden dependency or I/O", (name) => {
    const source = readFileSync(join(srcDir, name), "utf8");
    expect(violations(source, `src/${name}`)).toEqual([]);
  });

  it("only imports zod and sibling modules", () => {
    for (const name of files) {
      for (const spec of specifiers(readFileSync(join(srcDir, name), "utf8"))) {
        expect(spec === "zod" || /^\.\/[\w-]+\.ts$/.test(spec), `${name}: ${spec}`).toBe(true);
      }
    }
  });

  describe("negative fixtures are rejected", () => {
    it.each([
      ["fs", "import { readFileSync } from 'fs';"],
      ["node:fs", "import { readFileSync } from 'node:fs';"],
      ["node:fs/promises", "import { readFile } from 'node:fs/promises';"],
      ["net", "import net from 'net';"],
      ["http", "import http from 'node:http';"],
      ["https", "import https from 'https';"],
      ["child_process", "import { exec } from 'node:child_process';"],
      ["dynamic import of fs", "const fs = await import('node:fs');"],
      ["re-export of fs", "export * from 'node:fs';"],
      ["@whenture/db", "import { schema } from '@whenture/db';"],
      ["@whenture/db subpath", "import { x } from '@whenture/db/schema';"],
      ["relative database import", "import { schema } from '../../db/src/schema.ts';"],
      ["relative path into apps", "import { app } from '../../../apps/api/src/main.ts';"],
      ["apps by path", "import { app } from 'apps/api/src/main.ts';"],
      ["global fetch", "const res = await fetch('https://example.com');"],
      ["globalThis.fetch", "await globalThis.fetch('https://example.com');"],
    ])("%s", (_label, fixture) => {
      expect(violations(fixture)).not.toEqual([]);
    });

    it("accepts the allowed forms", () => {
      expect(
        violations(
          "import { z } from 'zod';\nexport * from './common.ts';\nexport type { A } from './a.ts';",
        ),
      ).toEqual([]);
    });
  });
});
