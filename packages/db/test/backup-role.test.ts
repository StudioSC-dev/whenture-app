import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { connect } from "./helpers.ts";

const owner = connect("ownerUrl");
const denied = { code: "42501" };
const APP_SCHEMAS = ["app", "prices", "drizzle"];
const LOGIN = "backup_roles_test";
const PRIVATE_SCHEMA = "private_roles_test";

let backup: ReturnType<typeof postgres>;

beforeAll(async () => {
  const password = randomBytes(12).toString("hex");
  await owner.unsafe(`DROP SCHEMA IF EXISTS ${PRIVATE_SCHEMA} CASCADE`);
  await owner.unsafe(`CREATE SCHEMA ${PRIVATE_SCHEMA}`);
  await owner.unsafe(`CREATE TABLE ${PRIVATE_SCHEMA}.secret (v text)`);
  await owner.unsafe(`INSERT INTO ${PRIVATE_SCHEMA}.secret VALUES ('hidden')`);
  await owner.unsafe(`DROP ROLE IF EXISTS ${LOGIN}`);
  await owner.unsafe(`CREATE ROLE ${LOGIN} LOGIN PASSWORD '${password}' IN ROLE whenture_backup`);
  const url = new URL(inject("db").ownerUrl);
  url.username = LOGIN;
  url.password = password;
  backup = postgres(url.toString(), { max: 1, onnotice: () => {} });
});

afterAll(async () => {
  await backup?.end();
  await owner.unsafe(`DROP SCHEMA IF EXISTS ${PRIVATE_SCHEMA} CASCADE`);
  await owner.unsafe(`DROP ROLE IF EXISTS ${LOGIN}`);
});

describe("whenture_backup", () => {
  it("is a NOLOGIN group with no special attributes", async () => {
    const [role] = await owner<{ login: boolean; super: boolean; bypass: boolean }[]>`
      SELECT rolcanlogin AS login, rolsuper AS super, rolbypassrls AS bypass
      FROM pg_roles WHERE rolname = 'whenture_backup'`;
    expect(role).toEqual({ login: false, super: false, bypass: false });
  });

  it("reads every table and sequence in every app schema", async () => {
    const tables = await owner<{ s: string; t: string; ok: boolean }[]>`
      SELECT n.nspname AS s, c.relname AS t, has_table_privilege(${LOGIN}, c.oid, 'SELECT') AS ok
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY(${APP_SCHEMAS}) AND c.relkind IN ('r', 'p')`;
    expect(new Set(tables.map((r) => r.s))).toEqual(new Set(APP_SCHEMAS));
    expect(tables.filter((r) => !r.ok)).toEqual([]);

    const sequences = await owner<{ s: string; t: string; ok: boolean }[]>`
      SELECT n.nspname AS s, c.relname AS t, has_sequence_privilege(${LOGIN}, c.oid, 'SELECT') AS ok
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY(${APP_SCHEMAS}) AND c.relkind = 'S'`;
    expect(sequences.filter((r) => !r.ok)).toEqual([]);
  });

  it("holds no write privilege on any table in any app schema", async () => {
    const rows = await owner<{ s: string; t: string; priv: string }[]>`
      SELECT n.nspname AS s, c.relname AS t, p.priv
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(priv)
      WHERE n.nspname = ANY(${APP_SCHEMAS}) AND c.relkind IN ('r', 'p')
        AND has_table_privilege(${LOGIN}, c.oid, p.priv)`;
    expect(rows).toEqual([]);
  });

  it("is refused INSERT, UPDATE, DELETE and TRUNCATE in every app schema", async () => {
    const targets = [
      ["app", "trip"],
      ["prices", "watch_route"],
      ["drizzle", "__drizzle_migrations"],
    ] as const;
    for (const [schema, table] of targets) {
      const t = `${schema}.${table}`;
      await expect(backup.unsafe(`DELETE FROM ${t}`)).rejects.toMatchObject(denied);
      await expect(backup.unsafe(`TRUNCATE ${t}`)).rejects.toMatchObject(denied);
      await expect(backup.unsafe(`UPDATE ${t} SET id = id`)).rejects.toMatchObject(denied);
      await expect(backup.unsafe(`INSERT INTO ${t} DEFAULT VALUES`)).rejects.toMatchObject(denied);
    }
  });

  it("cannot execute prices.ensure_partitions, directly or through PUBLIC", async () => {
    const [row] = await owner<{ login: boolean; group: boolean }[]>`
      SELECT has_function_privilege(${LOGIN}, 'prices.ensure_partitions(int)', 'EXECUTE') AS login,
             has_function_privilege('whenture_backup', 'prices.ensure_partitions(int)', 'EXECUTE') AS "group"`;
    expect(row).toEqual({ login: false, group: false });
    await expect(backup`SELECT prices.ensure_partitions(1)`).rejects.toMatchObject(denied);
  });

  it("cannot read a table in a private non-app schema", async () => {
    await expect(backup.unsafe(`SELECT * FROM ${PRIVATE_SCHEMA}.secret`)).rejects.toMatchObject(
      denied,
    );
  });

  it("reads app data, and a table made later is readable too", async () => {
    await expect(backup`SELECT count(*) FROM app.trip`).resolves.toBeDefined();
    await owner`CREATE TABLE app.backup_roles_later (v int)`;
    try {
      await expect(backup`SELECT count(*) FROM app.backup_roles_later`).resolves.toBeDefined();
    } finally {
      await owner`DROP TABLE app.backup_roles_later`;
    }
  });
});
