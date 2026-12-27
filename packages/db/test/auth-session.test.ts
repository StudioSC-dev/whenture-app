import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres, { type Sql } from "postgres";
import { describe, expect, inject, it } from "vitest";
import { applyMigrations, applyRoles } from "../src/setup.ts";
import { describeSchema, dumpRows, readCatalog } from "./catalog.ts";
import { createScratchDatabase, journalEntries, migrationsPrefix } from "./legacy-db.ts";

const packageRoot = new URL("../", import.meta.url);
const denied = { code: "42501" };

/** The migrations before `0005_auth_session`, or up to and including it. */
async function migrations(which: "before" | "through"): Promise<string> {
  const entries = await journalEntries();
  const at = entries.findIndex((e) => e.tag.endsWith("_auth_session"));
  if (at < 0) throw new Error("no auth_session migration in the journal");
  return await migrationsPrefix(which === "before" ? at : at + 1);
}

/** Every table outside Postgres's own schemas. */
async function tableNames(sql: Sql): Promise<string[]> {
  const rows = await sql<{ name: string }[]>`
    SELECT n.nspname || '.' || c.relname AS name FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
     ORDER BY 1`;
  return rows.map((r) => r.name);
}

/** A new traveler with one sign-in method. */
async function traveler(sql: Sql): Promise<{ userId: string; identityId: string }> {
  const [user] = await sql<{ id: string }[]>`
    INSERT INTO app.app_user DEFAULT VALUES RETURNING id`;
  const userId = user?.id ?? "";
  const [identity] = await sql<{ id: string }[]>`
    INSERT INTO app.user_identity (user_id, issuer, subject)
    VALUES (${userId}, 'https://issuer.auth-session.test', ${randomBytes(8).toString("hex")})
    RETURNING id`;
  return { userId, identityId: identity?.id ?? "" };
}

const newHash = () => randomBytes(32).toString("hex");

async function insertSession(sql: Sql, identityId: string, hash = newHash()): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO app.auth_session (identity_id, token_hash, expires_at)
    VALUES (${identityId}, ${hash}, now() + interval '30 days') RETURNING id`;
  return row?.id ?? "";
}

async function sessionCount(sql: Sql, identityId: string): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM app.auth_session WHERE identity_id = ${identityId}`;
  return row?.n ?? -1;
}

describe("auth session table", () => {
  it("is all its migration adds, with the right access from the roles applied before it", async () => {
    const db = await createScratchDatabase(inject("db").ownerUrl);
    try {
      // A database at the preceding migration, with the roles applied there and not again.
      await db.migrateWith(await migrations("before"));
      await db.sql.unsafe(await readFile(new URL("sql/partitions.sql", packageRoot), "utf8"));
      await applyRoles(db.url);
      const appTables = (await readCatalog(db.sql, "app")).tables;
      const tablesBefore = await tableNames(db.sql);
      const appBefore = await describeSchema(db.sql, "app");
      const pricesBefore = await describeSchema(db.sql, "prices");
      await traveler(db.sql);
      const rowsBefore = await dumpRows(db.sql, "app", appTables);

      const through = await migrations("through");
      await db.migrateWith(through);
      const appAfter = await describeSchema(db.sql, "app");
      await db.migrateWith(through);
      expect(await describeSchema(db.sql, "app"), "a second run is a no-op").toEqual(appAfter);

      const before = new Set(tablesBefore);
      expect((await tableNames(db.sql)).filter((t) => !before.has(t))).toEqual([
        "app.auth_session",
      ]);
      expect(await describeSchema(db.sql, "prices")).toEqual(pricesBefore);
      expect(await dumpRows(db.sql, "app", appTables)).toEqual(rowsBefore);

      const diff = (kind: "columns" | "indexes" | "constraints" | "enums") => ({
        added: appAfter[kind].filter((x) => !appBefore[kind].includes(x)).sort(),
        removed: appBefore[kind].filter((x) => !appAfter[kind].includes(x)).sort(),
      });
      expect(appAfter.partitions).toEqual(appBefore.partitions);
      expect(appAfter.routines).toEqual(appBefore.routines);
      expect(appAfter.policies).toEqual(appBefore.policies);
      expect(diff("enums")).toEqual({ added: [], removed: [] });
      expect(diff("columns")).toEqual({
        added: [
          "auth_session.created_at timestamp with time zone true now()",
          "auth_session.expires_at timestamp with time zone true ",
          "auth_session.id uuid true uuidv7()",
          "auth_session.identity_id uuid true ",
          "auth_session.last_renewed_at timestamp with time zone true now()",
          "auth_session.token_hash text true ",
        ],
        removed: [],
      });
      expect(diff("constraints")).toEqual({
        added: [
          "auth_session auth_session_created_at_not_null NOT NULL created_at",
          "auth_session auth_session_expires_at_not_null NOT NULL expires_at",
          "auth_session auth_session_id_not_null NOT NULL id",
          "auth_session auth_session_identity_id_not_null NOT NULL identity_id",
          "auth_session auth_session_identity_id_user_identity_id_fk FOREIGN KEY (identity_id) REFERENCES app.user_identity(id) ON DELETE CASCADE",
          "auth_session auth_session_last_renewed_at_not_null NOT NULL last_renewed_at",
          "auth_session auth_session_pkey PRIMARY KEY (id)",
          "auth_session auth_session_token_hash_not_null NOT NULL token_hash",
          "auth_session auth_session_token_hash_unique UNIQUE (token_hash)",
        ],
        removed: [],
      });
      expect(diff("indexes")).toEqual({
        added: [
          "auth_session auth_session_identity_idx CREATE INDEX auth_session_identity_idx ON app.auth_session USING btree (identity_id)",
          "auth_session auth_session_pkey CREATE UNIQUE INDEX auth_session_pkey ON app.auth_session USING btree (id)",
          "auth_session auth_session_token_hash_unique CREATE UNIQUE INDEX auth_session_token_hash_unique ON app.auth_session USING btree (token_hash)",
        ],
        removed: [],
      });

      // The API login inserts, reads, updates and deletes through the default privileges.
      const { identityId } = await traveler(db.sql);
      const apiUrl = new URL(inject("db").apiUrl);
      apiUrl.pathname = new URL(db.url).pathname;
      const api = postgres(apiUrl.toString(), { max: 1, onnotice: () => {} });
      try {
        const id = await insertSession(api, identityId);
        expect(await sessionCount(api, identityId)).toBe(1);
        const updated = await api`
          UPDATE app.auth_session SET last_renewed_at = now() WHERE id = ${id} RETURNING id`;
        expect(updated).toHaveLength(1);
        const deleted = await api`DELETE FROM app.auth_session WHERE id = ${id} RETURNING id`;
        expect(deleted).toHaveLength(1);
      } finally {
        await api.end();
      }

      // The backup only reads. Every other role is refused even a read.
      const as = (role: string, statement: string) =>
        db.sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${role}`);
          return await tx.unsafe(statement);
        });
      await insertSession(db.sql, identityId);
      expect(await as("whenture_backup", "SELECT id FROM app.auth_session")).toHaveLength(1);
      for (const statement of [
        `INSERT INTO app.auth_session (identity_id, token_hash, expires_at)
           VALUES ('${identityId}', 'x', now())`,
        "UPDATE app.auth_session SET expires_at = now()",
        "DELETE FROM app.auth_session",
      ]) {
        await expect(as("whenture_backup", statement), statement).rejects.toMatchObject(denied);
      }
      for (const role of [
        "whenture_scraper",
        "whenture_analytics",
        "whenture_notebook",
        "whenture_powersync",
      ]) {
        await expect(
          as(role, "SELECT id FROM app.auth_session"),
          `${role} must not read it`,
        ).rejects.toMatchObject(denied);
      }

      const published = await db.sql<{ tablename: string }[]>`
        SELECT tablename FROM pg_publication_tables WHERE pubname = 'powersync'`;
      expect(published.length).toBeGreaterThan(0);
      expect(published.map((r) => r.tablename)).not.toContain("auth_session");
    } finally {
      await db.drop();
    }
  });

  it("refuses two equal hashes, and loses its rows with the identity or the user", async () => {
    const db = await createScratchDatabase(inject("db").ownerUrl);
    try {
      await applyMigrations(db.url);
      const one = await traveler(db.sql);
      const two = await traveler(db.sql);
      const hash = newHash();
      await insertSession(db.sql, one.identityId, hash);
      await expect(insertSession(db.sql, two.identityId, hash)).rejects.toMatchObject({
        code: "23505",
        constraint_name: "auth_session_token_hash_unique",
      });
      await insertSession(db.sql, one.identityId);
      await insertSession(db.sql, two.identityId);

      await db.sql`DELETE FROM app.user_identity WHERE id = ${one.identityId}`;
      expect(await sessionCount(db.sql, one.identityId)).toBe(0);
      expect(await sessionCount(db.sql, two.identityId)).toBe(1);

      await db.sql`DELETE FROM app.app_user WHERE id = ${two.userId}`;
      expect(await sessionCount(db.sql, two.identityId)).toBe(0);
    } finally {
      await db.drop();
    }
  });
});
