import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const SKIP = new Set(["node_modules", "dist", ".git", ".turbo", ".data", ".venv"]);
const SOURCE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
// A real import or re-export starts its line; test fixtures that quote one start with a quote or "["
const S3_CLIENT =
  /^\s*(?:(?:(?:import|export)\b|\})[^\n]*\bfrom\s+|import\s+|(?:const|let|var)\b[^\n]*(?:await\s+import|require)\s*\(\s*)["']@aws-sdk\//m;

async function* sourceFiles(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (SOURCE.test(entry.name)) yield path;
  }
}

describe("no vendor in business code", () => {
  it("no file outside packages/adapters imports the S3 client package", async () => {
    const offenders: string[] = [];
    let scanned = 0;
    for await (const file of sourceFiles(repoRoot)) {
      const rel = relative(repoRoot, file).split(sep).join("/");
      scanned += 1;
      if (rel.startsWith("packages/adapters/")) continue;
      if (S3_CLIENT.test(await readFile(file, "utf8"))) offenders.push(rel);
    }
    expect(scanned).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });

  it("the pattern matches real imports and skips quoted fixtures", () => {
    for (const line of [
      'import { S3Client } from "@aws-sdk/client-s3";',
      'import type { S3Client } from "@aws-sdk/client-s3";',
      '} from "@aws-sdk/client-s3";',
      'export * from "@aws-sdk/client-s3";',
      'import "@aws-sdk/client-s3";',
      'const s3 = await import("@aws-sdk/client-s3");',
    ])
      expect(S3_CLIENT.test(line), line).toBe(true);
    for (const line of [
      `["vendor SDK", "import type { S3Client } from '@aws-sdk/client-s3';"],`,
      "type C = typeof import('@aws-sdk/client-s3');",
    ])
      expect(S3_CLIENT.test(line), line).toBe(false);
  });

  it("the S3 client is imported inside packages/adapters (the check can see it)", async () => {
    const text = await readFile(join(repoRoot, "packages/adapters/src/s3-blob/s3-blob.ts"), "utf8");
    expect(S3_CLIENT.test(text)).toBe(true);
  });
});
