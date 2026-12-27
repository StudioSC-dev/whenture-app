import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Sql } from "postgres";
import { createDb } from "../src/client.ts";
import { migrationsFolder } from "../src/setup.ts";

export type JournalEntry = { idx: number; tag: string };

/** The committed migrations, in order, read from the Drizzle journal. */
export async function journalEntries(): Promise<JournalEntry[]> {
  const text = await readFile(join(migrationsFolder, "meta", "_journal.json"), "utf8");
  const journal = JSON.parse(text) as { entries: JournalEntry[] };
  return journal.entries;
}

/** A copy of the migrations folder holding only the first `count` migrations. */
export async function migrationsPrefix(count: number): Promise<string> {
  const entries = (await journalEntries()).slice(0, count);
  const dir = await mkdtemp(join(tmpdir(), "whenture-migrations-"));
  await cp(migrationsFolder, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as Record<string, unknown>;
  await writeFile(journalPath, JSON.stringify({ ...journal, entries }));
  return dir;
}

export type ScratchDatabase = {
  url: string;
  sql: Sql;
  /** Applies a migrations folder; no partitions, no roles. */
  migrateWith(folder: string): Promise<void>;
  drop(): Promise<void>;
};

/** A new empty database in the test container, so a test can stop at an older migration. */
export async function createScratchDatabase(ownerUrl: string): Promise<ScratchDatabase> {
  const name = `scratch_${randomBytes(6).toString("hex")}`;
  const admin = postgres(ownerUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const u = new URL(ownerUrl);
  u.pathname = `/${name}`;
  const url = u.toString();
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  return {
    url,
    sql,
    async migrateWith(folder) {
      const db = createDb(url, { max: 1, role: "owner" });
      try {
        await migrate(db, { migrationsFolder: folder });
      } finally {
        await db.$client.end();
      }
    },
    async drop() {
      await sql.end();
      await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

/**
 * The migrations up to and including `0001_*`, as a folder plus the number of migrations in it.
 * Tests of that migration apply this folder, so a later migration cannot change their results.
 */
export async function throughSchemaRules(): Promise<{ folder: string; count: number }> {
  const entries = await journalEntries();
  const at = entries.findIndex((e) => e.tag.startsWith("0001_"));
  if (at < 0) throw new Error("no 0001 migration in the journal");
  return { folder: await migrationsPrefix(at + 1), count: at + 1 };
}
