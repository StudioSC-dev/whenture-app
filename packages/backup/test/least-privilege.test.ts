import { spawn } from "node:child_process";
import { MemoryBlobStore } from "@whenture/ports/fakes";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DUMP_SCHEMAS, parseBackupConfig, runBackup } from "../src/index.ts";
import {
  commandEnv,
  PG_DUMP,
  PG_RESTORE,
  type SourceDb,
  startSourceDb,
  startTestS3,
  type TestS3Server,
} from "./support/fixtures.ts";

const denied = { code: "42501" };
let source: SourceDb;
let s3: TestS3Server;
let backup: Sql;
let owner: Sql;

beforeAll(async () => {
  [source, s3] = await Promise.all([startSourceDb(), startTestS3()]);
  owner = postgres(source.ownerUrl, { max: 1, onnotice: () => {} });
  backup = postgres(source.backupUrl, { max: 1, onnotice: () => {} });
  await owner.unsafe("CREATE SCHEMA private_notes");
  await owner.unsafe("CREATE TABLE private_notes.diary (entry text)");
  await owner.unsafe("INSERT INTO private_notes.diary VALUES ('keep out of backups')");
});

afterAll(async () => {
  await Promise.all([backup?.end(), owner?.end()]);
  await Promise.all([source?.stop(), s3?.stop()]);
});

function listArchive(dump: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(PG_RESTORE, ["--list"], { stdio: ["pipe", "pipe", "ignore"] });
    let text = "";
    child.stdout.on("data", (c: Buffer) => {
      text += c.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(text) : reject(new Error(`list ${code}`))));
    child.stdin.end(dump);
  });
}

describe("backup login is least privilege", () => {
  it("can run pg_dump, and the dump excludes a table in a private non-app schema", async () => {
    const store = new MemoryBlobStore();
    const out = await runBackup(
      parseBackupConfig(
        commandEnv(s3.config, { BACKUP_DATABASE_URL: source.backupUrl, PG_DUMP_BIN: PG_DUMP }),
      ),
      { store },
    );
    const listing = await listArchive((await store.get(out.dumpKey)) ?? new Uint8Array());
    expect(listing).toContain("TABLE app trip");
    expect(listing).toContain("TABLE prices destination");
    expect(listing).toContain("TABLE drizzle __drizzle_migrations");
    expect(listing).not.toContain("private_notes");
    expect(listing).not.toContain("diary");
  });

  it("cannot select a table in a private non-app schema", async () => {
    await expect(backup`SELECT * FROM private_notes.diary`).rejects.toMatchObject(denied);
    await expect(backup`SELECT count(*) FROM app.trip`).resolves.toBeDefined();
  });

  it("cannot INSERT, UPDATE, DELETE or TRUNCATE any table in any app schema", async () => {
    const tables = await owner<{ s: string; t: string }[]>`
      SELECT n.nspname AS s, c.relname AS t
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY(${[...DUMP_SCHEMAS]}) AND c.relkind IN ('r', 'p')`;
    expect(new Set(tables.map((r) => r.s))).toEqual(new Set(DUMP_SCHEMAS));
    const writable = await owner<{ s: string; t: string; p: string }[]>`
      SELECT n.nspname AS s, c.relname AS t, p.priv AS p
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p(priv)
      WHERE n.nspname = ANY(${[...DUMP_SCHEMAS]}) AND c.relkind IN ('r', 'p')
        AND has_table_privilege('backup_test', c.oid, p.priv)`;
    expect(writable).toEqual([]);

    for (const schema of DUMP_SCHEMAS) {
      const t = {
        app: "app.trip",
        prices: "prices.watch_route",
        drizzle: "drizzle.__drizzle_migrations",
      }[schema];
      await expect(backup.unsafe(`INSERT INTO ${t} DEFAULT VALUES`)).rejects.toMatchObject(denied);
      await expect(backup.unsafe(`UPDATE ${t} SET id = id`)).rejects.toMatchObject(denied);
      await expect(backup.unsafe(`DELETE FROM ${t}`)).rejects.toMatchObject(denied);
      await expect(backup.unsafe(`TRUNCATE ${t}`)).rejects.toMatchObject(denied);
    }
  });

  it("cannot execute prices.ensure_partitions", async () => {
    const [row] = await owner<{ login: boolean }[]>`
      SELECT has_function_privilege('backup_test', 'prices.ensure_partitions(int)', 'EXECUTE') AS login`;
    expect(row?.login).toBe(false);
    await expect(backup`SELECT prices.ensure_partitions(1)`).rejects.toMatchObject(denied);
  });
});
