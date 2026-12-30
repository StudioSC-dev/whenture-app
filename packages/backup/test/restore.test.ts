import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { S3BlobStore } from "@whenture/adapters/s3-blob";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncInventory } from "../../db/sync/inventory.ts";
import {
  parseBackupConfig,
  parseRestoreConfig,
  RestoreError,
  type RestoreStep,
  restoreBackup,
  runBackup,
} from "../src/index.ts";
import { manifestKeyFor } from "../src/keys.ts";
import { fakeTool } from "./support/fake-tools.ts";
import {
  BIN_DIR,
  commandEnv,
  countingRelay,
  FIXTURE_TRIPS,
  PG_DUMP,
  PG_RESTORE,
  plantFlightRows,
  REPO_ROOT,
  type SourceDb,
  startSourceDb,
  startTestS3,
  type TestS3Server,
  withLogin,
} from "./support/fixtures.ts";

let source: SourceDb;
let s3: TestS3Server;
let cluster: StartedPostgreSqlContainer;
let store: S3BlobStore;
let bucket: TestS3Server["config"];
const scratch: string[] = [];
let counter = 0;

const MIGRATIONS = readdirSync(new URL("../../db/migrations/", import.meta.url)).filter((f) =>
  f.endsWith(".sql"),
).length;

beforeAll(async () => {
  [source, s3, cluster] = await Promise.all([
    startSourceDb(),
    startTestS3(),
    new PostgreSqlContainer("postgres:18")
      .withDatabase("postgres")
      .withUsername("whenture_owner")
      .withPassword("restore-target-pw")
      .withTmpFs({ "/var/lib/postgresql": "rw" })
      .start(),
  ]);
  bucket = await s3.newBucket();
  store = new S3BlobStore(bucket);
  await runBackup(
    parseBackupConfig(
      commandEnv(bucket, { BACKUP_DATABASE_URL: source.backupUrl, PG_DUMP_BIN: PG_DUMP }),
    ),
    { store },
  );
});

afterAll(async () => {
  store?.destroy();
  await Promise.all([source?.stop(), s3?.stop(), cluster?.stop()]);
  await Promise.all(scratch.map((d) => rm(d, { recursive: true, force: true })));
});

/** A new empty database on the target server, returned as its owner URL. */
async function freshTarget(): Promise<string> {
  counter += 1;
  const name = `restore_${counter}`;
  const admin = postgres(cluster.getConnectionUri(), { max: 1 });
  try {
    await admin.unsafe(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(cluster.getConnectionUri());
  url.pathname = `/${name}`;
  return url.toString();
}

function config(target: string, extra: Record<string, string> = {}) {
  return parseRestoreConfig(
    commandEnv(bucket, {
      RESTORE_OWNER_DATABASE_URL: target,
      PG_RESTORE_BIN: PG_RESTORE,
      ...extra,
    }),
  );
}

async function withSql<T>(url: string, fn: (sql: Sql) => Promise<T>): Promise<T> {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

const hasSchema = (url: string) =>
  withSql(url, async (sql) => {
    const [row] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_namespace WHERE nspname IN ('app', 'prices', 'drizzle')`;
    return (row?.n ?? 0) > 0;
  });

async function failedAt(promise: Promise<unknown>): Promise<RestoreError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RestoreError) return error;
    throw error;
  }
  throw new Error("expected the restore to fail");
}

function runCli(
  env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`${BIN_DIR}restore.ts`], { env, cwd: REPO_ROOT });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString();
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("restore is tested", () => {
  it("restores the fixture rows into an empty Postgres 18, then checks migrations and privileges", async () => {
    const target = await freshTarget();
    const steps: string[] = [];
    const out = await restoreBackup(config(target), { store, log: (l) => steps.push(l) });

    expect(steps.map((l) => l.split(/[ :]/)[0])).toEqual([
      "verified",
      "pg_restore",
      "migrations",
      "roles",
      "publication",
      "privileges",
      "publication",
    ]);
    expect(out.migrationLevel).toBe(MIGRATIONS);
    expect(out.manifest.migrationLevel).toBe(MIGRATIONS);

    const [rows, expected] = await Promise.all([
      withSql(target, (sql) => sql`SELECT id, title, owner_id FROM app.trip ORDER BY id`),
      withSql(source.ownerUrl, (sql) => sql`SELECT id, title, owner_id FROM app.trip ORDER BY id`),
    ]);
    expect(rows.map((r) => [r.id, r.title])).toEqual(FIXTURE_TRIPS.map(([id, t]) => [id, t]));
    expect(rows).toEqual(expected);
    const published = await withSql(
      target,
      (sql) =>
        sql<
          { t: string }[]
        >`SELECT schemaname || '.' || tablename AS t FROM pg_publication_tables WHERE pubname = 'powersync' ORDER BY 1`,
    );
    const synced = Object.entries(syncInventory)
      .filter(([, e]) => e.synced)
      .map(([name]) => `app.${name}`)
      .sort();
    expect(synced.length).toBeGreaterThan(0);
    expect(published.map((r) => r.t)).toEqual(synced);
    const users = await withSql(target, (sql) => sql`SELECT email FROM app.app_user`);
    expect(users.map((u) => u.email)).toEqual(["fixture@example.test"]);
    const dest = await withSql(target, (sql) => sql`SELECT name, airports FROM prices.destination`);
    expect(dest).toEqual([{ name: "Tokyo", airports: ["HND", "NRT"] }]);

    await withSql(target, async (sql) => {
      const [level] = await sql<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
      expect(level?.n).toBe(MIGRATIONS);
      const [priv] = await sql<{ api: boolean; backup: boolean }[]>`
        SELECT has_function_privilege('whenture_api', 'prices.ensure_partitions(int)', 'EXECUTE') AS api,
               has_function_privilege('whenture_backup', 'prices.ensure_partitions(int)', 'EXECUTE') AS backup`;
      expect(priv).toEqual({ api: false, backup: false });

      // The API login reads the app tables it needs
      await sql.unsafe(
        `CREATE ROLE api_restore_${counter} LOGIN PASSWORD 'api-pw' IN ROLE whenture_api`,
      );
    });
    const apiUrl = withLogin(target, `api_restore_${counter}`, "api-pw");
    const trips = await withSql(apiUrl, (sql) => sql`SELECT title FROM app.trip ORDER BY id`);
    expect(trips).toHaveLength(FIXTURE_TRIPS.length);
    await withSql(apiUrl, async (sql) => {
      await expect(sql`SELECT prices.ensure_partitions(1)`).rejects.toMatchObject({
        code: "42501",
      });
    });
  });

  it("the command reports ready for cutover only after the checks, and a second run on the same target refuses", async () => {
    const target = await freshTarget();
    const env = commandEnv(bucket, {
      RESTORE_OWNER_DATABASE_URL: target,
      PG_RESTORE_BIN: PG_RESTORE,
    });
    const ok = await runCli(env);
    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/READY FOR CUTOVER: restored backups\/whenture-\d{8}T\d{6}Z\.dump/);
    expect(ok.stdout.indexOf("privileges checked")).toBeLessThan(
      ok.stdout.indexOf("READY FOR CUTOVER"),
    );
    expect(ok.stdout).not.toContain("restore-target-pw");

    const again = await runCli(env);
    expect(again.code).toBe(1);
    expect(again.stdout).not.toContain("READY FOR CUTOVER");
    expect(again.stderr).toMatch(/restore stopped at check-target/);
    expect(again.stderr).not.toContain("restore-target-pw");
  });

  it("a backup without flight_lookup rows restores, with the table empty and call times kept", async () => {
    await plantFlightRows(source.ownerUrl);
    const own = await s3.newBucket();
    const ownStore = new S3BlobStore(own);
    try {
      await runBackup(
        parseBackupConfig(
          commandEnv(own, { BACKUP_DATABASE_URL: source.backupUrl, PG_DUMP_BIN: PG_DUMP }),
        ),
        { store: ownStore },
      );
    } finally {
      ownStore.destroy();
    }
    const target = await freshTarget();
    const run = await runCli(
      commandEnv(own, { RESTORE_OWNER_DATABASE_URL: target, PG_RESTORE_BIN: PG_RESTORE }),
    );
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("READY FOR CUTOVER");

    await withSql(target, async (sql) => {
      const [lookups] = await sql<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM app.flight_lookup`;
      expect(lookups?.n).toBe(0);
      const calls = await sql<{ at: Date }[]>`SELECT called_at AS at FROM app.flight_source_call`;
      expect(calls.map((c) => c.at.toISOString())).toEqual(["2027-02-10T01:02:03.000Z"]);
    });
  });

  it("a tampered dump fails the sha256 check before pg_restore runs", async () => {
    const own = await s3.newBucket();
    const ownStore = new S3BlobStore(own);
    try {
      const made = await runBackup(
        parseBackupConfig(
          commandEnv(own, { BACKUP_DATABASE_URL: source.backupUrl, PG_DUMP_BIN: PG_DUMP }),
        ),
        { store: ownStore },
      );
      const dump = (await ownStore.get(made.dumpKey)) ?? new Uint8Array();
      const tampered = new Uint8Array(dump);
      tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
      await ownStore.put(made.dumpKey, tampered);

      const marker = join(await mkdtemp(join(tmpdir(), "whenture-marker-")), "ran");
      scratch.push(dirname(marker));
      const spy = await fakeTool("pg_restore", `touch ${marker}`);
      scratch.push(dirname(spy));
      const target = await freshTarget();
      const cfg = parseRestoreConfig(
        commandEnv(own, { RESTORE_OWNER_DATABASE_URL: target, PG_RESTORE_BIN: spy }),
      );
      for (const key of [null, made.dumpKey]) {
        const error = await failedAt(
          restoreBackup({ ...cfg, backupKey: key }, { store: ownStore }),
        );
        expect(error.step).toBe(key === null ? "select-backup" : "verify-sha256");
        expect(error.message).toMatch(/sha256 does not match/);
      }
      expect(existsSync(marker)).toBe(false);
      expect(await hasSchema(target)).toBe(false);

      // A manifest that does not exist is refused the same way
      await ownStore.delete(manifestKeyFor(made.dumpKey));
      const error = await failedAt(
        restoreBackup({ ...cfg, backupKey: made.dumpKey }, { store: ownStore }),
      );
      expect(error.step).toBe("verify-sha256");
      expect(existsSync(marker)).toBe(false);
    } finally {
      ownStore.destroy();
    }
  });

  it("a URL whose query names another database is refused before a connection or pg_restore", async () => {
    const live = new URL(await freshTarget());
    await withSql(live.toString(), (sql) => sql.unsafe("CREATE SCHEMA app"));
    const empty = new URL(await freshTarget()).pathname.slice(1);
    const network = await countingRelay(live);
    const marker = join(await mkdtemp(join(tmpdir(), "whenture-marker-")), "ran");
    scratch.push(dirname(marker));
    const spy = await fakeTool("pg_restore", `echo "$PGDATABASE" >> ${marker}; exit 1`);
    scratch.push(dirname(spy));
    try {
      const run = await runCli(
        commandEnv(bucket, {
          RESTORE_OWNER_DATABASE_URL: `${network.url}?dbname=${empty}`,
          PG_RESTORE_BIN: spy,
        }),
      );
      expect(existsSync(marker)).toBe(false);
      expect(network.opened()).toBe(0);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("RESTORE_OWNER_DATABASE_URL must not set dbname ");
      expect(run.stderr).not.toContain("restore-target-pw");
    } finally {
      await network.close();
    }
  });

  it("refuses a target that already holds the app schemas", async () => {
    const target = await freshTarget();
    await withSql(target, (sql) => sql.unsafe("CREATE SCHEMA app"));
    const error = await failedAt(restoreBackup(config(target), { store }));
    expect(error.step).toBe("check-target");
  });

  describe("each failing step stops there and never reports ready", () => {
    it("pg_restore failure: no migrations, no roles", async () => {
      const bin = await fakeTool("pg_restore", "echo 'pg_restore: error: boom' >&2; exit 1");
      scratch.push(dirname(bin));
      const calls: string[] = [];
      const error = await failedAt(
        restoreBackup(config(await freshTarget(), { PG_RESTORE_BIN: bin }), {
          store,
          runMigrations: async () => void calls.push("migrate"),
          applyRoles: async () => void calls.push("roles"),
        }),
      );
      expect(error.step satisfies RestoreStep).toBe("pg_restore");
      expect(error.message).toContain("boom");
      expect(calls).toEqual([]);
    });

    it("migration failure: no roles", async () => {
      const calls: string[] = [];
      const error = await failedAt(
        restoreBackup(config(await freshTarget()), {
          store,
          runMigrations: async () => {
            calls.push("migrate");
            throw new Error("migration 0001 failed");
          },
          applyRoles: async () => void calls.push("roles"),
        }),
      );
      expect(error.step).toBe("migrate");
      expect(calls).toEqual(["migrate"]);
    });

    it("roles failure: stops before the privilege checks", async () => {
      const error = await failedAt(
        restoreBackup(config(await freshTarget()), {
          store,
          applyRoles: async () => {
            throw new Error("roles.sql failed");
          },
        }),
      );
      expect(error.step).toBe("roles");
    });

    /** A release folder whose db scripts do what the test says, to drive the real command. */
    async function stubRelease(
      migrate: string,
      roles: string,
    ): Promise<{ dir: string; marker: string }> {
      const dir = await mkdtemp(join(tmpdir(), "whenture-release-"));
      scratch.push(dir);
      await mkdir(join(dir, "packages/db/scripts"), { recursive: true });
      const marker = join(dir, "roles-ran");
      await writeFile(join(dir, "packages/db/scripts/migrate.ts"), migrate);
      await writeFile(join(dir, "packages/db/scripts/roles.ts"), roles.replace("MARKER", marker));
      return { dir, marker };
    }

    it("the command: a failing migration script exits non-zero, runs no roles and prints no ready line", async () => {
      const { dir, marker } = await stubRelease(
        "console.error('migrate stub failed'); process.exit(1);",
        "import { writeFileSync } from 'node:fs'; writeFileSync('MARKER', 'x');",
      );
      const result = await runCli(
        commandEnv(bucket, {
          RESTORE_OWNER_DATABASE_URL: await freshTarget(),
          PG_RESTORE_BIN: PG_RESTORE,
          RESTORE_RELEASE_DIR: dir,
        }),
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/restore stopped at migrate: .*migrate stub failed/);
      expect(result.stdout).not.toContain("READY FOR CUTOVER");
      expect(existsSync(marker)).toBe(false);
    });

    it("the command: a failing roles script exits non-zero and prints no ready line", async () => {
      const { dir, marker } = await stubRelease(
        "process.exit(0);",
        "import { writeFileSync } from 'node:fs'; writeFileSync('MARKER', 'x'); process.exit(1);",
      );
      const result = await runCli(
        commandEnv(bucket, {
          RESTORE_OWNER_DATABASE_URL: await freshTarget(),
          PG_RESTORE_BIN: PG_RESTORE,
          RESTORE_RELEASE_DIR: dir,
        }),
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/restore stopped at roles/);
      expect(result.stdout).not.toContain("READY FOR CUTOVER");
      expect(existsSync(marker)).toBe(true);
    });
  });

  describe("the powersync publication", () => {
    it("a failing publication step stops there, and the command never reports ready", async () => {
      const error = await failedAt(
        restoreBackup(config(await freshTarget()), {
          store,
          createPublication: async () => {
            throw new Error("cannot create publication");
          },
        }),
      );
      expect(error.step).toBe("publication");
    });

    it("a skipped publication step fails the final check with a clear message", async () => {
      const error = await failedAt(
        restoreBackup(config(await freshTarget()), { store, createPublication: async () => {} }),
      );
      expect(error.step).toBe("publication-check");
      expect(error.message).toContain(
        "powersync publication is missing or does not list the synced tables",
      );
    });

    it("a publication with the wrong tables fails the final check", async () => {
      const error = await failedAt(
        restoreBackup(config(await freshTarget()), {
          store,
          createPublication: async (cfg) => {
            await withSql(cfg.ownerDatabaseUrl, (sql) =>
              sql.unsafe("CREATE PUBLICATION powersync FOR TABLE app.trip"),
            );
          },
        }),
      );
      expect(error.step).toBe("publication-check");
    });
  });

  describe("a fixture where ensure_partitions stays executable", () => {
    it.each([
      ["the API group", "whenture_api", /role whenture_api can execute/],
      ["the backup group", "whenture_backup", /role whenture_backup can execute/],
      ["PUBLIC", "PUBLIC", /PUBLIC can execute/],
    ])(
      "%s: the command's check fails and nothing is reported ready",
      async (_name, grantee, pattern) => {
        const target = await freshTarget();
        const error = await failedAt(
          restoreBackup(config(target), {
            store,
            applyRoles: async (cfg) => {
              // The real roles, then the leak
              const real = await import("../../db/src/setup.ts");
              await real.applyRoles(cfg.ownerDatabaseUrl);
              await withSql(cfg.ownerDatabaseUrl, (sql) =>
                sql.unsafe(`GRANT EXECUTE ON FUNCTION prices.ensure_partitions(int) TO ${grantee}`),
              );
            },
          }),
        );
        expect(error.step).toBe("privileges");
        expect(error.message).toMatch(pattern);
      },
    );

    it("a configured login that can execute it fails the check", async () => {
      const target = await freshTarget();
      const login = `leaky_login_${counter}`;
      const error = await failedAt(
        restoreBackup(config(target, { RESTORE_CHECK_ROLES: login }), {
          store,
          applyRoles: async (cfg) => {
            const real = await import("../../db/src/setup.ts");
            await real.applyRoles(cfg.ownerDatabaseUrl);
            await withSql(cfg.ownerDatabaseUrl, async (sql) => {
              await sql.unsafe(`CREATE ROLE ${login} NOLOGIN`);
              await sql.unsafe(
                `GRANT EXECUTE ON FUNCTION prices.ensure_partitions(int) TO ${login}`,
              );
            });
          },
        }),
      );
      expect(error.step).toBe("privileges");
      expect(error.message).toContain(`role ${login} can execute`);
    });
  });
});
