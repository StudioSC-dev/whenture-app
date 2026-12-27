import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import postgres, { type Sql, type TransactionSql } from "postgres";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { syncedTables } from "../sync/inventory.ts";
import { createScratchDatabase, journalEntries, throughSchemaRules } from "./legacy-db.ts";
import { seedApp } from "./schema-fixtures.ts";

const run = promisify(execFile);
const packageRoot = new URL("../", import.meta.url);
const repoRoot = new URL("../../../", import.meta.url);

const SYNCED = syncedTables()
  .map((table) => `app.${table}`)
  .sort();

/** Runs one of the db scripts (`scripts/<name>.ts`) against `url`, as `pnpm db:<name>` does. */
async function dbScript(name: "reset" | "migrate" | "roles", url: string): Promise<void> {
  await run(process.execPath, [`scripts/${name}.ts`], {
    cwd: packageRoot,
    env: { PATH: process.env.PATH ?? "", OWNER_DATABASE_URL: url, WHENTURE_ENV: "dev" },
  });
}

/**
 * The `powersync` publication as the catalog records it: its flags, its explicit table entries
 * (with any row filter or column list), and any schema-wide entries.
 */
async function publication(sql: Sql | TransactionSql) {
  const flags = await sql<
    {
      puballtables: boolean;
      pubinsert: boolean;
      pubupdate: boolean;
      pubdelete: boolean;
      pubtruncate: boolean;
    }[]
  >`SELECT puballtables, pubinsert, pubupdate, pubdelete, pubtruncate
    FROM pg_publication WHERE pubname = 'powersync'`;
  const entries = await sql<{ name: string; has_filter: boolean; has_columns: boolean }[]>`
    SELECT n.nspname || '.' || c.relname AS name,
           r.prqual IS NOT NULL AS has_filter,
           r.prattrs IS NOT NULL AS has_columns
    FROM pg_publication_rel r
    JOIN pg_publication p ON p.oid = r.prpubid
    JOIN pg_class c ON c.oid = r.prrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE p.pubname = 'powersync'
    ORDER BY 1`;
  const schemas = await sql<{ nspname: string }[]>`
    SELECT n.nspname FROM pg_publication_namespace pn
    JOIN pg_publication p ON p.oid = pn.pnpubid
    JOIN pg_namespace n ON n.oid = pn.pnnspid
    WHERE p.pubname = 'powersync'`;
  return { flags, entries, schemas };
}

/** Asserts the publication exists with exactly the synced tables, every row and column, all events. */
async function expectPublication(sql: Sql | TransactionSql, step: string): Promise<void> {
  const { flags, entries, schemas } = await publication(sql);
  expect(flags, `${step}: one powersync publication`).toEqual([
    { puballtables: false, pubinsert: true, pubupdate: true, pubdelete: true, pubtruncate: true },
  ]);
  expect(schemas, `${step}: no schema-wide entries`).toEqual([]);
  expect(
    entries.map((e) => e.name),
    `${step}: explicit entries are the synced tables`,
  ).toEqual(SYNCED);
  for (const entry of entries) {
    expect(entry, `${step}: ${entry.name} has no row filter or column list`).toEqual({
      name: entry.name,
      has_filter: false,
      has_columns: false,
    });
  }
}

/**
 * The lines of the first table under `## Commands` in README.md. The search stops at the next
 * heading, so a table in a later section never counts; no table there gives an empty list.
 */
function commandsTableLines(text: string): string[] {
  const lines = text.split("\n");
  const heading = lines.findIndex((line) => line.trim() === "## Commands");
  if (heading < 0) return [];
  const next = lines.findIndex((line, i) => i > heading && /^#{1,6} /.test(line));
  const section = lines.slice(heading + 1, next < 0 ? lines.length : next);
  const start = section.findIndex((line) => line.startsWith("|"));
  if (start < 0) return [];
  let end = start;
  while (end < section.length && section[end]?.startsWith("|")) end++;
  return section.slice(start, end);
}

const BOOTSTRAP =
  /CREATE ROLE powersync_replication LOGIN REPLICATION PASSWORD '<[^'>]+>' IN ROLE whenture_powersync;/g;

/** Problems with the bootstrap command for the PowerSync login, as roles.sql and README.md document it. */
function bootstrapProblems(rolesSql: string, readme: string): string[] {
  const problems: string[] = [];
  const inRoles = rolesSql.match(BOOTSTRAP) ?? [];
  const inReadme = readme.match(BOOTSTRAP) ?? [];
  if (inRoles.length !== 1) problems.push("roles.sql does not document the bootstrap once");
  if (inReadme.length !== 1) problems.push("README.md does not document the bootstrap once");
  const rolesLine = rolesSql.split("\n").findIndex((l) => l.includes("powersync_replication"));
  const rolesComment = rolesSql.split("\n").slice(Math.max(0, rolesLine - 4), rolesLine + 1);
  if (!rolesComment.every((l) => l.startsWith("--")))
    problems.push("roles.sql: the bootstrap is not in the comment block");
  if (!rolesComment.join("\n").includes("secret store"))
    problems.push("roles.sql does not say the password comes from the secret store");
  const readmeRow =
    commandsTableLines(readme).find((l) => l.startsWith("| `CREATE ROLE powersync_replication ")) ??
    "";
  if (!readmeRow.startsWith("| `CREATE ROLE powersync_replication "))
    problems.push("README.md has no Commands row for the bootstrap");
  if (!readmeRow.replace(/`[^`]*`/, "").includes("secret store"))
    problems.push("README.md does not say the password comes from the secret store");
  if (inRoles[0] !== inReadme[0]) problems.push("roles.sql and README.md differ");
  return problems;
}

/** The bootstrap command, once both documents agree on it. */
async function documentedBootstrap(): Promise<string> {
  const rolesSql = await readFile(new URL("sql/roles.sql", packageRoot), "utf8");
  const readme = await readFile(new URL("README.md", repoRoot), "utf8");
  expect(bootstrapProblems(rolesSql, readme)).toEqual([]);
  return rolesSql.match(BOOTSTRAP)?.[0] ?? "";
}

/** Every privilege granted directly to the group role, anywhere in the database. */
async function directGrants(sql: Sql | TransactionSql): Promise<string[]> {
  const rows = await sql<{ grant: string; grantable: boolean }[]>`
    WITH g AS (SELECT oid FROM pg_roles WHERE rolname = 'whenture_powersync')
    SELECT 'schema ' || n.nspname || ' ' || a.privilege_type AS grant, a.is_grantable AS grantable
      FROM pg_namespace n, aclexplode(n.nspacl) a, g WHERE a.grantee = g.oid
    UNION ALL
    SELECT 'table ' || ns.nspname || '.' || c.relname || ' ' || a.privilege_type, a.is_grantable
      FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace,
           aclexplode(c.relacl) a, g WHERE a.grantee = g.oid
    UNION ALL
    SELECT 'column ' || c.relname || '.' || att.attname || ' ' || a.privilege_type, a.is_grantable
      FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid,
           aclexplode(att.attacl) a, g WHERE a.grantee = g.oid
    UNION ALL
    SELECT 'database ' || d.datname || ' ' || a.privilege_type, a.is_grantable
      FROM pg_database d, aclexplode(d.datacl) a, g WHERE a.grantee = g.oid
    UNION ALL
    SELECT 'function ' || p.proname || ' ' || a.privilege_type, a.is_grantable
      FROM pg_proc p, aclexplode(p.proacl) a, g WHERE a.grantee = g.oid
    UNION ALL
    SELECT 'type ' || tn.nspname || '.' || t.typname || ' ' || a.privilege_type, a.is_grantable
      FROM pg_type t JOIN pg_namespace tn ON tn.oid = t.typnamespace,
           aclexplode(t.typacl) a, g WHERE a.grantee = g.oid
    UNION ALL
    SELECT 'default ' || d.defaclobjtype::text, a.is_grantable
      FROM pg_default_acl d, aclexplode(d.defaclacl) a, g WHERE a.grantee = g.oid
    UNION ALL
    SELECT 'member of ' || r.rolname, false
      FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid, g WHERE m.member = g.oid`;
  return rows.map((r) => (r.grantable ? `${r.grant} WITH GRANT OPTION` : r.grant)).sort();
}

const EXPECTED_GRANTS = ["schema app USAGE", ...SYNCED.map((t) => `table ${t} SELECT`)].sort();

/**
 * What the connected login may do in `app` and `prices`, each privilege checked on its own:
 * table privileges, column privileges (SELECT, INSERT, UPDATE, REFERENCES), and any column of a
 * synced table it cannot read. Returns the differences from SELECT on exactly the synced tables.
 */
async function loginPrivilegeProblems(login: Sql): Promise<string[]> {
  const tables = await login<{ name: string; privilege: string }[]>`
    SELECT n.nspname || '.' || c.relname AS name, p.privilege
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
                            'REFERENCES', 'TRIGGER', 'MAINTAIN']) AS p(privilege)
    WHERE n.nspname IN ('app', 'prices') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND has_table_privilege(current_user, c.oid, p.privilege)
    ORDER BY 1, 2`;
  const columns = await login<{ name: string; privilege: string }[]>`
    SELECT DISTINCT n.nspname || '.' || c.relname AS name, p.privilege
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS p(privilege)
    WHERE n.nspname IN ('app', 'prices') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND a.attnum > 0 AND NOT a.attisdropped
      AND has_column_privilege(current_user, c.oid, a.attnum, p.privilege)
    ORDER BY 1, 2`;
  const unreadable = await login<{ name: string }[]>`
    SELECT n.nspname || '.' || c.relname || '.' || a.attname AS name
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname || '.' || c.relname = ANY(${SYNCED}::text[])
      AND a.attnum > 0 AND NOT a.attisdropped
      AND NOT has_column_privilege(current_user, c.oid, a.attnum, 'SELECT')`;
  const expected = SYNCED.map((name) => `${name} SELECT`);
  const problems: string[] = [];
  const asText = (rows: { name: string; privilege: string }[]) =>
    rows.map((r) => `${r.name} ${r.privilege}`);
  for (const [level, found] of [
    ["table", asText(tables)],
    ["column", asText(columns)],
  ] as const) {
    for (const p of found) if (!expected.includes(p)) problems.push(`${level} ${p}`);
    for (const p of expected) if (!found.includes(p)) problems.push(`${level} lacks ${p}`);
  }
  for (const r of unreadable) problems.push(`column ${r.name} not readable`);
  return problems;
}

describe("publication and replication role survive reset and migrate", () => {
  let container: StartedPostgreSqlContainer;
  let url: string;
  let owner: Sql;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:18")
      .withDatabase("whenture")
      .withUsername("whenture_owner")
      .withPassword(randomBytes(12).toString("hex"))
      .withTmpFs({ "/var/lib/postgresql": "rw" })
      .withCommand(["postgres", "-c", "wal_level=logical"])
      .start();
    url = container.getConnectionUri();
    owner = postgres(url, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await owner?.end();
    await container?.stop();
  });

  it("runs on a container with logical WAL", async () => {
    const [row] = await owner<{ wal_level: string }[]>`SHOW wal_level`;
    expect(row?.wal_level).toBe("logical");
  });

  it("keeps the publication through two resets, migrate and roles, and the login reads only the synced tables", async () => {
    await dbScript("reset", url);
    await expectPublication(owner, "after the first reset");
    await dbScript("reset", url);
    await expectPublication(owner, "after the second reset");
    await dbScript("migrate", url);
    await expectPublication(owner, "after migrate");
    await dbScript("roles", url);
    await expectPublication(owner, "after roles");

    const [group] = await owner<{ rolcanlogin: boolean; rolreplication: boolean }[]>`
      SELECT rolcanlogin, rolreplication FROM pg_roles WHERE rolname = 'whenture_powersync'`;
    expect(group).toEqual({ rolcanlogin: false, rolreplication: false });

    expect(await directGrants(owner)).toEqual(EXPECTED_GRANTS);
    // Regression: a grant option on an otherwise expected grant fails the check.
    await owner.unsafe("GRANT SELECT ON app.trip TO whenture_powersync WITH GRANT OPTION");
    try {
      expect(await directGrants(owner)).toContain("table app.trip SELECT WITH GRANT OPTION");
      expect(await directGrants(owner)).not.toEqual(EXPECTED_GRANTS);
    } finally {
      await owner.unsafe("REVOKE GRANT OPTION FOR SELECT ON app.trip FROM whenture_powersync");
    }
    expect(await directGrants(owner)).toEqual(EXPECTED_GRANTS);
    // Regression: a grant on a type is a direct grant too.
    await owner.unsafe("GRANT USAGE ON TYPE app.trip_role TO whenture_powersync");
    try {
      expect(await directGrants(owner)).toEqual(
        [...EXPECTED_GRANTS, "type app.trip_role USAGE"].sort(),
      );
    } finally {
      await owner.unsafe("REVOKE USAGE ON TYPE app.trip_role FROM whenture_powersync");
    }
    expect(await directGrants(owner)).toEqual(EXPECTED_GRANTS);

    const roles = await documentedBootstrap();
    const password = randomBytes(12).toString("hex");
    await owner.unsafe(roles.replace(/'<[^'>]+>'/, `'${password}'`));
    try {
      const [login] = await owner<{ rolreplication: boolean; rolcanlogin: boolean }[]>`
        SELECT rolreplication, rolcanlogin FROM pg_roles WHERE rolname = 'powersync_replication'`;
      expect(login).toEqual({ rolreplication: true, rolcanlogin: true });

      const loginUrl = new URL(url);
      loginUrl.username = "powersync_replication";
      loginUrl.password = password;
      const replica = postgres(loginUrl.toString(), { max: 1, onnotice: () => {} });
      try {
        expect(await loginPrivilegeProblems(replica)).toEqual([]);
        // Regression: a column-level UPDATE through PUBLIC is caught, though the table already
        // has SELECT and has_table_privilege(UPDATE) stays false.
        await owner.unsafe("GRANT UPDATE (title) ON app.trip TO PUBLIC");
        try {
          expect(await loginPrivilegeProblems(replica)).toEqual(["column app.trip UPDATE"]);
        } finally {
          await owner.unsafe("REVOKE UPDATE (title) ON app.trip FROM PUBLIC");
        }
        expect(await loginPrivilegeProblems(replica)).toEqual([]);
        for (const table of SYNCED) {
          await expect(
            replica.unsafe(`SELECT * FROM ${table} LIMIT 1`),
            table,
          ).resolves.toBeDefined();
        }
      } finally {
        await replica.end();
      }
    } finally {
      await owner.unsafe("DROP ROLE IF EXISTS powersync_replication");
    }
  }, 240_000);

  it("the publication check rejects a row filter, a column list and a missing table", async () => {
    const others = SYNCED.filter((t) => t !== "app.trip" && t !== "app.notification").join(", ");
    await owner
      .begin(async (tx) => {
        await tx.unsafe(`ALTER PUBLICATION powersync SET TABLE ${others},
        app.trip WHERE (deleted_at IS NULL), app.notification (id, user_id)`);
        const { entries } = await publication(tx);
        expect(entries.filter((e) => e.has_filter).map((e) => e.name)).toEqual(["app.trip"]);
        expect(entries.filter((e) => e.has_columns).map((e) => e.name)).toEqual([
          "app.notification",
        ]);
        await expect(expectPublication(tx, "filtered")).rejects.toThrow();
        await tx.unsafe(`ALTER PUBLICATION powersync SET TABLE ${others}, app.trip`);
        await expect(expectPublication(tx, "missing")).rejects.toThrow();
        await tx.unsafe("ALTER PUBLICATION powersync SET TABLES IN SCHEMA app");
        await expect(expectPublication(tx, "schema")).rejects.toThrow();
        throw new Error("rollback");
      })
      .catch((error: unknown) => {
        if (!(error instanceof Error) || error.message !== "rollback") throw error;
      });
    await expectPublication(owner, "after the rolled-back changes");
  });
});

/** The tables seedApp writes. */
const SEEDED_TABLES = ["app_user", "trip", "booking", "cost_item", "stop"] as const;

/**
 * Every row of the seeded tables, keyed by primary key, with all column values: the row's
 * composite text (lossless, so SQL NULL and a JSON null differ) and its JSON for readable diffs.
 */
async function seededRows(
  sql: Sql | TransactionSql,
): Promise<Record<string, [string, string, unknown][]>> {
  const out: Record<string, [string, string, unknown][]> = {};
  for (const table of SEEDED_TABLES) {
    const [key] = await sql<{ columns: string[] }[]>`
      SELECT array_agg(a.attname::text ORDER BY k.ord) AS columns
      FROM pg_constraint con
      CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
      WHERE con.conrelid = ${`app.${table}`}::regclass AND con.contype = 'p'`;
    const columns = key?.columns ?? [];
    expect(columns.length, `${table} has a primary key`).toBeGreaterThan(0);
    const keyExpr = columns.map((c) => `t."${c}"::text`).join(" || ':' || ");
    const rows = await sql.unsafe<{ key: string; text: string; row: unknown }[]>(
      `SELECT ${keyExpr} AS key, t::text AS text, to_jsonb(t) AS row FROM app."${table}" t ORDER BY 1`,
    );
    out[table] = rows.map((r) => [r.key, r.text, r.row]);
  }
  return out;
}

describe("publication migration upgrades a populated 0001 database", () => {
  it("applies 0002 with db:migrate, creates the publication and keeps the rows", async () => {
    const entries = await journalEntries();
    expect(entries.map((e) => e.tag)).toContain("0002_powersync_publication");
    const scratch = await createScratchDatabase(inject("db").ownerUrl);
    try {
      const { folder } = await throughSchemaRules();
      await scratch.migrateWith(folder);
      expect((await publication(scratch.sql)).flags).toEqual([]);

      await scratch.sql.begin(async (tx) => {
        await seedApp(tx);
      });
      const before = await seededRows(scratch.sql);
      expect(
        Object.fromEntries(Object.entries(before).map(([t, rows]) => [t, rows.length])),
      ).toEqual({ app_user: 2, trip: 2, booking: 1, cost_item: 1, stop: 1 });

      await dbScript("migrate", scratch.url);
      await expectPublication(scratch.sql, "after migrating from 0001");
      expect(await seededRows(scratch.sql)).toEqual(before);

      // Regressions: a changed value with the same row count fails the comparison, and so does
      // a SQL NULL turned into a JSON null, which to_jsonb alone renders the same.
      for (const change of [
        "UPDATE app.cost_item SET amount_minor = amount_minor + 1",
        "UPDATE app.booking SET details = 'null'::jsonb WHERE details IS NULL",
      ]) {
        await scratch.sql
          .begin(async (tx) => {
            const changed = await tx.unsafe(change);
            expect(changed.count, change).toBe(1);
            expect(await seededRows(tx), change).not.toEqual(before);
            throw new Error("rollback");
          })
          .catch((error: unknown) => {
            if (!(error instanceof Error) || error.message !== "rollback") throw error;
          });
      }
      expect(await seededRows(scratch.sql)).toEqual(before);
      const [applied] = await scratch.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
      expect(applied?.n).toBe(entries.length);
    } finally {
      await scratch.drop();
    }
  }, 120_000);
});

describe("dev postgres runs with logical wal", () => {
  it("dev.yml starts postgres with wal_level=logical", async () => {
    const text = await readFile(new URL("infra/compose/dev.yml", repoRoot), "utf8");
    const compose = parseYaml(text) as { services: { postgres: { command?: unknown } } };
    const command = compose.services.postgres.command;
    expect(Array.isArray(command)).toBe(true);
    const args = command as string[];
    expect(args[0]).toBe("postgres");
    const settings = args.flatMap((arg, i) => (args[i - 1] === "-c" ? [arg] : []));
    expect(settings).toContain("wal_level=logical");
    expect(settings.filter((s) => s.startsWith("wal_level="))).toEqual(["wal_level=logical"]);
  });
});

describe("the PowerSync bootstrap command is documented", () => {
  it("appears once in roles.sql and once in the README.md Commands table, word for word", async () => {
    const rolesSql = await readFile(new URL("sql/roles.sql", packageRoot), "utf8");
    const readme = await readFile(new URL("README.md", repoRoot), "utf8");
    expect(bootstrapProblems(rolesSql, readme)).toEqual([]);
    const withoutRow = readme
      .split("\n")
      .filter((l) => !l.includes("powersync_replication"))
      .join("\n");
    expect(bootstrapProblems(rolesSql, withoutRow)).toContain(
      "README.md does not document the bootstrap once",
    );
    const changed = readme.replace("whenture_powersync;", "whenture_api;");
    expect(bootstrapProblems(rolesSql, changed)).not.toEqual([]);
  });

  it("fails when the README.md row moves into another table", async () => {
    const rolesSql = await readFile(new URL("sql/roles.sql", packageRoot), "utf8");
    const readme = await readFile(new URL("README.md", repoRoot), "utf8");
    const lines = readme.split("\n");
    const row = lines.find((l) => l.startsWith("| `CREATE ROLE powersync_replication ")) ?? "";
    expect(row).not.toBe("");
    const moved = `${lines.filter((l) => l !== row).join("\n")}\n\n## Other\n\n| Command | What it does |\n|---|---|\n${row}\n`;
    expect(bootstrapProblems(rolesSql, moved)).toContain(
      "README.md has no Commands row for the bootstrap",
    );
  });

  it("does not read a later table when the README.md Commands table is gone", async () => {
    const rolesSql = await readFile(new URL("sql/roles.sql", packageRoot), "utf8");
    const readme = await readFile(new URL("README.md", repoRoot), "utf8");
    const table = commandsTableLines(readme);
    expect(table.length).toBeGreaterThan(2);
    const gone = readme
      .split("\n")
      .filter((l) => !table.includes(l))
      .join("\n");
    const later = `${gone}\n\n## Other\n\n${table.join("\n")}\n`;
    expect(commandsTableLines(later)).toEqual([]);
    expect(bootstrapProblems(rolesSql, later)).toContain(
      "README.md has no Commands row for the bootstrap",
    );
  });
});
