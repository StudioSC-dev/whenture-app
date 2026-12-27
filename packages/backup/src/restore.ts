import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseS3BlobConfig, type S3BlobConfig } from "@whenture/adapters/s3-blob";
import type { BlobStore } from "@whenture/ports";
import postgres from "postgres";
import { z } from "zod";
import { DUMP_SCHEMAS } from "./backup.ts";
import { type Env, parseSettings, postgresUrl } from "./env.ts";
import { listBackups, manifestKeyFor } from "./keys.ts";
import { findNewestVerified, type Manifest, verifyBackup } from "./manifest.ts";
import { childEnv, pgEnv, runProgram } from "./pg.ts";

/** The repository root this code runs from, which is the release whose migrations and roles apply. */
const DEFAULT_RELEASE_DIR = fileURLToPath(new URL("../../../", import.meta.url));

export type RestoreConfig = {
  ownerDatabaseUrl: string;
  /** A specific dump key, or null for the newest backup that verifies. */
  backupKey: string | null;
  releaseDir: string;
  pgRestoreBin: string;
  /** Roles beyond whenture_api and whenture_backup whose privileges are checked, for example login roles. */
  extraRoles: string[];
  s3: S3BlobConfig;
};

/**
 * Settings: RESTORE_OWNER_DATABASE_URL (the fresh, empty target, as its owner), BACKUP_S3_*,
 * RESTORE_BACKUP_KEY (default: newest verified), RESTORE_RELEASE_DIR (default: this checkout),
 * PG_RESTORE_BIN (default pg_restore) and RESTORE_CHECK_ROLES (comma separated, default none).
 */
export function parseRestoreConfig(env: Env): RestoreConfig {
  const s = parseSettings(env, {
    RESTORE_OWNER_DATABASE_URL: postgresUrl,
    RESTORE_BACKUP_KEY: z
      .string()
      .regex(
        /^backups\/whenture-\d{8}T\d{6}Z\.dump$/,
        "must be a backups/whenture-<timestamp>.dump key",
      )
      .optional(),
    RESTORE_RELEASE_DIR: z.string().optional().default(DEFAULT_RELEASE_DIR),
    PG_RESTORE_BIN: z.string().optional().default("pg_restore"),
    RESTORE_CHECK_ROLES: z
      .string()
      .regex(
        /^[A-Za-z_][A-Za-z0-9_$]*(,[A-Za-z_][A-Za-z0-9_$]*)*$/,
        "must be role names separated by commas",
      )
      .optional(),
  });
  return {
    ownerDatabaseUrl: s.RESTORE_OWNER_DATABASE_URL,
    backupKey: s.RESTORE_BACKUP_KEY ?? null,
    releaseDir: s.RESTORE_RELEASE_DIR,
    pgRestoreBin: s.PG_RESTORE_BIN,
    extraRoles: s.RESTORE_CHECK_ROLES ? s.RESTORE_CHECK_ROLES.split(",") : [],
    s3: parseS3BlobConfig(env, "BACKUP_S3_"),
  };
}

export type RestoreStep =
  | "select-backup"
  | "verify-sha256"
  | "check-target"
  | "pg_restore"
  | "migrate"
  | "roles"
  | "publication"
  | "migration-level"
  | "privileges"
  | "publication-check";

export class RestoreError extends Error {
  readonly step: RestoreStep;

  constructor(step: RestoreStep, message: string) {
    super(`restore stopped at ${step}: ${message}`);
    this.name = "RestoreError";
    this.step = step;
  }
}

export type RestoreDeps = {
  store: BlobStore;
  log?: (line: string) => void;
  /** Runs the matching release's migrations on the target. Default: its packages/db/scripts/migrate.ts. */
  runMigrations?: (config: RestoreConfig) => Promise<void>;
  /** Applies the matching release's roles on the target. Default: its packages/db/scripts/roles.ts. */
  applyRoles?: (config: RestoreConfig) => Promise<void>;
  /** Recreates the `powersync` publication on the target. Default: the synced tables in the release's inventory. */
  createPublication?: (config: RestoreConfig) => Promise<void>;
};

export type RestoreOutcome = { dumpKey: string; manifest: Manifest; migrationLevel: number };

async function runReleaseScript(config: RestoreConfig, script: string): Promise<void> {
  const result = await runProgram(process.execPath, [`packages/db/scripts/${script}`], {
    env: childEnv({ OWNER_DATABASE_URL: config.ownerDatabaseUrl }),
    cwd: config.releaseDir,
  });
  if (result.code !== 0)
    throw new Error(`${script} exited with code ${result.code}: ${result.stderr.slice(-400)}`);
}

/** The synced tables, from the matching release's packages/db/sync/inventory.ts. */
async function syncedTables(releaseDir: string): Promise<string[]> {
  const url = pathToFileURL(join(releaseDir, "packages/db/sync/inventory.ts")).href;
  const mod = (await import(url)) as {
    syncInventory: Record<string, { synced: boolean }>;
  };
  const tables = Object.entries(mod.syncInventory)
    .filter(([, entry]) => entry.synced)
    .map(([name]) => name)
    .sort();
  if (tables.length === 0) throw new Error("the sync inventory lists no synced tables");
  return tables;
}

/**
 * pg_dump with schema filters does not dump publications, and the restored migration journal
 * already lists the migration that made it, so it is made again here: exactly the synced tables,
 * with no row filters and no column lists, as migration 0002 does.
 */
async function createPowersyncPublication(config: RestoreConfig): Promise<void> {
  const tables = await syncedTables(config.releaseDir);
  const sql = postgres(config.ownerDatabaseUrl, {
    max: 1,
    connect_timeout: 15,
    onnotice: () => {},
  });
  try {
    await sql.unsafe("DROP PUBLICATION IF EXISTS powersync");
    await sql.unsafe(
      `CREATE PUBLICATION powersync FOR TABLE ${tables.map((t) => `app.${t}`).join(", ")} WITH (publish = 'insert, update, delete, truncate')`,
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function publicationTables(url: string): Promise<string[] | null> {
  const sql = postgres(url, { max: 1, connect_timeout: 15, onnotice: () => {} });
  try {
    const [pub] = await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM pg_publication WHERE pubname = 'powersync'`;
    if (!pub || pub.n === 0) return null;
    const rows = await sql<{ t: string }[]>`
      SELECT schemaname || '.' || tablename AS t FROM pg_publication_tables WHERE pubname = 'powersync'`;
    return rows.map((r) => r.t).sort();
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const ENSURE_PARTITIONS = "prices.ensure_partitions(int)";

/** Problems with who may execute prices.ensure_partitions, and whether the API can read its tables. */
async function privilegeProblems(url: string, config: RestoreConfig): Promise<string[]> {
  const sql = postgres(url, { max: 1, connect_timeout: 15, onnotice: () => {} });
  const problems: string[] = [];
  try {
    const [pub] = await sql<{ open: boolean }[]>`
      SELECT (p.proacl IS NULL OR EXISTS (
        SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
      )) AS open
      FROM pg_proc p WHERE p.oid = ${ENSURE_PARTITIONS}::regprocedure`;
    if (!pub || pub.open) problems.push(`PUBLIC can execute ${ENSURE_PARTITIONS}`);

    for (const role of ["whenture_api", "whenture_backup", ...config.extraRoles]) {
      const [row] = await sql<{ exists: boolean; can: boolean | null }[]>`
        SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${role}) AS exists,
               CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${role})
                    THEN has_function_privilege(${role}, ${ENSURE_PARTITIONS}, 'EXECUTE') END AS can`;
      if (!row?.exists) problems.push(`role ${role} does not exist`);
      else if (row.can) problems.push(`role ${role} can execute ${ENSURE_PARTITIONS}`);
    }

    const unreadable = await sql<{ t: string }[]>`
      SELECT c.relname AS t
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p')
        AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'whenture_api')
        AND NOT has_table_privilege('whenture_api', c.oid, 'SELECT')`;
    for (const row of unreadable) problems.push(`whenture_api cannot read app.${row.t}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
  return problems;
}

/**
 * Restores a verified backup into a fresh, empty database, in this order: select and verify the
 * backup (size and sha256), check the target is empty, pg_restore, the matching release's
 * migrations, its roles, the migration level, then the privilege checks. Stops at the first
 * failure with a RestoreError naming the step. Returning means the target is ready for the
 * cutover checklist in docs/deploy/backup-restore.md; nothing here changes any other database.
 */
export async function restoreBackup(
  config: RestoreConfig,
  deps: RestoreDeps,
): Promise<RestoreOutcome> {
  const log = deps.log ?? (() => {});
  const { store } = deps;

  // 1. Pick the backup and verify its sha256 before anything touches the target
  let verified: { manifest: Manifest; dump: Uint8Array; dumpKey: string };
  if (config.backupKey) {
    const check = await verifyBackup(store, {
      dumpKey: config.backupKey,
      manifestKey: manifestKeyFor(config.backupKey),
    });
    if (!check.ok) throw new RestoreError("verify-sha256", check.reason);
    verified = { manifest: check.manifest, dump: check.dump, dumpKey: config.backupKey };
  } else {
    const { found, skipped } = await findNewestVerified(store, await listBackups(store));
    if (!found)
      throw new RestoreError(
        "select-backup",
        skipped.length === 0
          ? "no backups found"
          : `no backup verifies: ${skipped.map((s) => s.reason).join("; ")}`,
      );
    verified = { manifest: found.manifest, dump: found.dump, dumpKey: found.entry.dumpKey };
  }
  log(
    `verified ${verified.dumpKey}: ${verified.manifest.bytes} bytes, sha256 ${verified.manifest.sha256}`,
  );

  // 2. The target must be empty: never restore over a live database
  const sql = postgres(config.ownerDatabaseUrl, {
    max: 1,
    connect_timeout: 15,
    onnotice: () => {},
  });
  try {
    const [row] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = ANY(${[...DUMP_SCHEMAS]})`;
    if (!row || row.n > 0)
      throw new RestoreError(
        "check-target",
        `the target already has ${DUMP_SCHEMAS.join(", ")} schemas; use a fresh, empty database`,
      );
  } catch (error) {
    if (error instanceof RestoreError) throw error;
    throw new RestoreError("check-target", "cannot connect to the target database");
  } finally {
    await sql.end({ timeout: 5 });
  }

  // 3. pg_restore: no owners and no ACLs, because the roles do not exist on a fresh server
  let restored: Awaited<ReturnType<typeof runProgram>>;
  try {
    restored = await runProgram(
      config.pgRestoreBin,
      [
        "--no-owner",
        "--no-acl",
        "--exit-on-error",
        "--no-password",
        `--dbname=${pgEnv(config.ownerDatabaseUrl).PGDATABASE}`,
      ],
      { env: childEnv(pgEnv(config.ownerDatabaseUrl)), stdin: verified.dump },
    );
  } catch {
    throw new RestoreError("pg_restore", `cannot run ${config.pgRestoreBin}`);
  }
  if (restored.code !== 0)
    throw new RestoreError(
      "pg_restore",
      `exited with code ${restored.code}: ${restored.stderr.split("\n").slice(-3).join(" | ")}`,
    );
  log("pg_restore done");

  // 4. The matching release's migrations, which also re-apply the revoke on ensure_partitions
  try {
    await (deps.runMigrations ?? ((c) => runReleaseScript(c, "migrate.ts")))(config);
  } catch (error) {
    throw new RestoreError("migrate", error instanceof Error ? error.message : "failed");
  }
  log("migrations applied");

  // 5. Roles
  try {
    await (deps.applyRoles ?? ((c) => runReleaseScript(c, "roles.ts")))(config);
  } catch (error) {
    throw new RestoreError("roles", error instanceof Error ? error.message : "failed");
  }
  log("roles applied");

  // 5b. The PowerSync publication, which pg_dump leaves out
  try {
    await (deps.createPublication ?? createPowersyncPublication)(config);
  } catch (error) {
    throw new RestoreError("publication", error instanceof Error ? error.message : "failed");
  }
  log("publication created");

  // 6 and 7. Migration level and privileges
  const check = postgres(config.ownerDatabaseUrl, {
    max: 1,
    connect_timeout: 15,
    onnotice: () => {},
  });
  let level: number;
  try {
    const [row] = await check<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    level = row?.n ?? 0;
  } catch {
    throw new RestoreError("migration-level", "cannot read the migration journal");
  } finally {
    await check.end({ timeout: 5 });
  }
  if (level < verified.manifest.migrationLevel)
    throw new RestoreError(
      "migration-level",
      `target is at migration ${level}, behind the backup's ${verified.manifest.migrationLevel}; use the release that made the backup or a newer one`,
    );

  let problems: string[];
  try {
    problems = await privilegeProblems(config.ownerDatabaseUrl, config);
  } catch {
    throw new RestoreError("privileges", "cannot run the privilege checks");
  }
  if (problems.length > 0) throw new RestoreError("privileges", problems.join("; "));
  log("privileges checked");

  const PUBLICATION_PROBLEM = "powersync publication is missing or does not list the synced tables";
  let expected: string[];
  let actual: string[] | null;
  try {
    expected = (await syncedTables(config.releaseDir)).map((t) => `app.${t}`).sort();
    actual = await publicationTables(config.ownerDatabaseUrl);
  } catch {
    throw new RestoreError("publication-check", PUBLICATION_PROBLEM);
  }
  if (!actual || actual.join(",") !== expected.join(","))
    throw new RestoreError("publication-check", PUBLICATION_PROBLEM);
  log("publication checked");

  return { dumpKey: verified.dumpKey, manifest: verified.manifest, migrationLevel: level };
}
