import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db } from "@whenture/db";
import { FakeIdentity, FakeRouting, MemoryBlobStore } from "@whenture/ports/fakes";
import pino from "pino";
import { createApp } from "../src/app.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** Where the generated document is committed. */
export const openapiPath = fileURLToPath(
  new URL("../../../packages/contracts/openapi.json", import.meta.url),
);

/** A `db` that throws on any use: generating the document must not query anything. */
function offlineDb(): Db {
  return new Proxy(
    {},
    {
      get(_target, property) {
        throw new Error(`openapi generation must not use the database (db.${String(property)})`);
      },
    },
  ) as Db;
}

/** Runs the repo's Biome over `text` as if it were `openapi.json`, so `biome check` accepts it. */
export function formatOpenApi(text: string): string {
  const result = spawnSync(
    "pnpm",
    ["exec", "biome", "format", `--stdin-file-path=${openapiPath}`],
    {
      cwd: repoRoot,
      input: text,
      encoding: "utf8",
    },
  );
  if (result.status !== 0) throw new Error(`biome format failed: ${result.stderr}`);
  return result.stdout;
}

/**
 * The OpenAPI 3.1 document as Biome-formatted JSON text. Pure and deterministic: the app is built
 * with fakes, no listener is opened and no database connection is made.
 */
export function generateOpenApi(): string {
  const app = createApp({
    db: offlineDb(),
    identity: new FakeIdentity(),
    log: pino({ level: "silent" }),
    now: () => new Date(0),
    routing: new FakeRouting(),
    files: new MemoryBlobStore(),
  });
  const document = app.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "Whenture API", version: "1.0.0" },
  });
  return formatOpenApi(`${JSON.stringify(document, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(openapiPath, generateOpenApi());
}
