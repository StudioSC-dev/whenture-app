import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Sql } from "postgres";
import { createDb } from "./client.ts";

const packageRoot = new URL("../", import.meta.url);

export const migrationsFolder = fileURLToPath(new URL("migrations", packageRoot));
const partitionsFile = new URL("sql/partitions.sql", packageRoot);
const rolesFile = new URL("sql/roles.sql", packageRoot);

/** A single-connection client for running setup SQL as the owner. */
export function ownerClient(url: string): Sql {
  return postgres(url, {
    max: 1,
    connection: { application_name: "whenture-owner" },
    onnotice: () => {},
  });
}

async function runSqlFile(url: string, file: URL): Promise<void> {
  const text = await readFile(file, "utf8");
  const sql = ownerClient(url);
  try {
    await sql.unsafe(text);
  } finally {
    await sql.end();
  }
}

/**
 * Applies the committed Drizzle migrations, then sql/partitions.sql (the partition function and
 * the current month plus three ahead). Both steps are idempotent. Run as the owner role.
 */
export async function applyMigrations(url: string): Promise<void> {
  const db = createDb(url, { max: 1, role: "owner" });
  try {
    await migrate(db, { migrationsFolder });
  } finally {
    await db.$client.end();
  }
  await runSqlFile(url, partitionsFile);
}

/** Applies sql/roles.sql. Needs applyMigrations first: it grants on tables and the function. */
export async function applyRoles(url: string): Promise<void> {
  await runSqlFile(url, rolesFile);
}

/** Drops everything the migrations created, so they can run again from scratch. */
export async function dropAll(url: string): Promise<void> {
  const sql = ownerClient(url);
  try {
    await sql.unsafe("DROP SCHEMA IF EXISTS app, prices, drizzle CASCADE");
  } finally {
    await sql.end();
  }
}
