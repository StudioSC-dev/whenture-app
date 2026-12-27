import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";
import { apiDir, repoRoot, run } from "./helpers.ts";

/** Files a grep -rn printed (`path:line:text`), unique and sorted. */
function matchedFiles(stdout: string): string[] {
  const files = stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.slice(0, line.indexOf(":")));
  return [...new Set(files)].sort();
}

it("adapter-import-boundary", () => {
  const result = run("grep", ["-rn", "@whenture/adapters", "apps/api/src"]);
  expect(result.status).toBe(0);
  expect(matchedFiles(result.stdout)).toEqual(["apps/api/src/main.ts"]);
});

it("jose-import-boundary", () => {
  const result = run("grep", [
    "-rnE",
    "--include=*.ts",
    "--exclude-dir=node_modules",
    "--exclude-dir=dist",
    `["']jose["']`,
    "apps",
  ]);
  expect(result.status).toBe(0);
  const files = matchedFiles(result.stdout);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) expect(file.startsWith("apps/api/dev/"), file).toBe(true);
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

it("no-startup-migration", () => {
  const files = sourceFiles(join(apiDir, "src"));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const where = relative(repoRoot, file);
    expect(text, `${where} imports a migrator`).not.toMatch(/migrator/i);
    expect(text, `${where} references migrate`).not.toMatch(/migrat/i);
  }
});

/** Cloud and identity vendor SDKs: allowed only inside packages/adapters (prime directive 1). */
const VENDOR_SDK =
  /^(?:@aws-sdk\/|aws-sdk$|@aws-amplify\/|aws-amplify$|@smithy\/|@google-cloud\/|googleapis$|@googleapis\/|google-auth-library$|firebase$|firebase-admin$|@firebase\/|@azure\/|@microsoft\/microsoft-graph-client$|@supabase\/|@auth0\/|auth0$|@clerk\/|@okta\/|@vercel\/|@cloudflare\/|cloudflare$|@neondatabase\/|@planetscale\/|@upstash\/|@netlify\/|@digitalocean\/|oci-|@oracle\/|next-auth$|@auth\/|@workos-inc\/|stytch$|@stytch\/|@kinde-oss\/|@descope\/|@logto\/|keycloak-js$|@keycloak\/|@fusionauth\/|@ory\/|appwrite$)/;
const PYTHON_VENDOR =
  /^\s*(?:import|from)\s+(?:boto3|botocore|google\.cloud|google\.auth|googleapiclient|azure|firebase_admin|supabase)\b/m;

/**
 * Module specifiers a JS or TS file imports, requires or re-exports. A specifier counts only when
 * no quote comes before it on its line, so an import written inside a string (a test sample) does
 * not.
 */
function importedModules(text: string): string[] {
  const pattern =
    /^[^"'`\n]*(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["']([^"']+)["']/gm;
  return [...text.matchAll(pattern)].map((match) => match[1] ?? "");
}

function vendorImports(file: string, text: string): string[] {
  if (/\.py$/.test(file)) return PYTHON_VENDOR.test(text) ? [`${file}: python vendor import`] : [];
  if (/(^|\/)package\.json$/.test(file)) {
    const manifest = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
    const names = [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ].flatMap((key) => Object.keys(manifest[key] ?? {}));
    return names.filter((name) => VENDOR_SDK.test(name)).map((name) => `${file}: ${name}`);
  }
  return importedModules(text)
    .filter((name) => VENDOR_SDK.test(name))
    .map((name) => `${file}: ${name}`);
}

it("no vendor in business code: no file outside packages/adapters imports a cloud or identity vendor SDK", () => {
  const listed = run("git", ["ls-files", "--cached", "--others", "--exclude-standard"]);
  expect(listed.status).toBe(0);
  const files = listed.stdout
    .split("\n")
    .filter((file) => /\.(?:[cm]?[jt]sx?|py)$|(?:^|\/)package\.json$/.test(file))
    .filter((file) => !file.startsWith("packages/adapters/"));
  expect(files.length).toBeGreaterThan(100);
  const offenders = files.flatMap((file) => {
    let text: string;
    try {
      text = readFileSync(join(repoRoot, file), "utf8");
    } catch {
      return [];
    }
    return vendorImports(file, text);
  });
  expect(offenders).toEqual([]);
});

it("the vendor check would catch an import, a require, a dependency and a python import", () => {
  expect(vendorImports("a.ts", 'import { S3Client } from "@aws-sdk/client-s3";')).toHaveLength(1);
  expect(vendorImports("b.ts", 'const admin = require("firebase-admin");')).toHaveLength(1);
  expect(vendorImports("c.ts", 'export * from "@supabase/supabase-js";')).toHaveLength(1);
  expect(vendorImports("d.ts", 'await import("@google-cloud/storage")')).toHaveLength(1);
  expect(vendorImports("e.ts", 'import "@clerk/clerk-js";')).toHaveLength(1);
  expect(
    vendorImports("package.json", JSON.stringify({ dependencies: { "@azure/identity": "1" } })),
  ).toHaveLength(1);
  expect(vendorImports("f.py", "import boto3\n")).toHaveLength(1);
  expect(vendorImports("g.py", "from google.cloud import storage\n")).toHaveLength(1);
  expect(vendorImports("h.ts", 'import { Hono } from "hono";')).toEqual([]);
  expect(vendorImports("j.ts", "const sample = \"import x from '@aws-sdk/client-s3'\";")).toEqual(
    [],
  );
  expect(vendorImports("i.ts", 'import postgres from "postgres";')).toEqual([]);
});
