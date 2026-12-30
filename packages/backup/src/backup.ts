import { closeSync, openSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseS3BlobConfig, type S3BlobConfig } from "@whenture/adapters/s3-blob";
import type { BlobStore } from "@whenture/ports";
import postgres from "postgres";
import { z } from "zod";
import type { Env } from "./env.ts";
import { parseSettings, postgresUrl, wholeNumber } from "./env.ts";
import { dumpKeyFor, listBackups, manifestKeyFor, stampOfKey } from "./keys.ts";
import {
  findNewestVerified,
  type Manifest,
  manifestBytes,
  sha256Hex,
  verifyBackup,
} from "./manifest.ts";
import { childEnv, pgEnv, runProgram } from "./pg.ts";

/** The schemas a backup covers: the app, the price data, and the migration journal. */
export const DUMP_SCHEMAS = ["app", "prices", "drizzle"] as const;

/**
 * Tables the dump keeps the definition of but no rows. The flight source's terms allow no store of
 * its data past 7 days, and a backup is kept longer.
 */
const ROWS_LEFT_OUT = ["app.flight_lookup"] as const;

export const DEFAULT_KEEP_DAYS = 30;
/** A dump below this many bytes is treated as a failure. A dump of the migrated schemas is well above it, so a smaller file means pg_dump produced almost nothing. */
export const DEFAULT_MIN_BYTES = 16384;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAGIC = new TextEncoder().encode("PGDMP");

export type BackupConfig = {
  databaseUrl: string;
  keepDays: number;
  minBytes: number;
  pgDumpBin: string;
  s3: S3BlobConfig;
};

/**
 * Settings: BACKUP_DATABASE_URL (the backup login), BACKUP_S3_* (the backup bucket),
 * BACKUP_KEEP_DAYS (default 30), BACKUP_MIN_BYTES (default 16384) and PG_DUMP_BIN (default pg_dump).
 */
export function parseBackupConfig(env: Env): BackupConfig {
  const s = parseSettings(env, {
    BACKUP_DATABASE_URL: postgresUrl,
    BACKUP_KEEP_DAYS: wholeNumber(1).optional().default(DEFAULT_KEEP_DAYS),
    BACKUP_MIN_BYTES: wholeNumber(1).optional().default(DEFAULT_MIN_BYTES),
    PG_DUMP_BIN: z.string().optional().default("pg_dump"),
  });
  return {
    databaseUrl: s.BACKUP_DATABASE_URL,
    keepDays: s.BACKUP_KEEP_DAYS,
    minBytes: s.BACKUP_MIN_BYTES,
    pgDumpBin: s.PG_DUMP_BIN,
    s3: parseS3BlobConfig(env, "BACKUP_S3_"),
  };
}

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

export type BackupDeps = {
  store: BlobStore;
  now?: () => Date;
  log?: (line: string) => void;
};

export type BackupOutcome = { dumpKey: string; manifest: Manifest; pruned: string[] };

type SourceFacts = { postgresVersion: string; migrationLevel: number; migrationHash: string };

async function readSourceFacts(databaseUrl: string): Promise<SourceFacts> {
  const sql = postgres(databaseUrl, { max: 1, connect_timeout: 15, onnotice: () => {} });
  try {
    const [version] = await sql<{ v: string }[]>`SELECT current_setting('server_version') AS v`;
    const [level] = await sql<{ n: number; hash: string | null }[]>`
      SELECT count(*)::int AS n, (array_agg(hash ORDER BY id DESC))[1] AS hash
      FROM drizzle.__drizzle_migrations`;
    if (!version || !level) throw new BackupError("the source database returned no version");
    return {
      postgresVersion: version.v,
      migrationLevel: level.n,
      migrationHash: level.hash ?? "",
    };
  } catch (error) {
    if (error instanceof BackupError) throw error;
    const code = (error as { code?: string }).code;
    throw new BackupError(`cannot read the source database${code ? ` (${code})` : ""}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Runs pg_dump into a temp file and returns its bytes. Throws unless it exits 0 with a sound archive. */
async function dumpToBytes(config: BackupConfig): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "whenture-backup-"));
  const file = join(dir, "dump");
  try {
    const fd = openSync(file, "w", 0o600);
    let result: Awaited<ReturnType<typeof runProgram>>;
    try {
      result = await runProgram(
        config.pgDumpBin,
        [
          "--format=custom",
          ...DUMP_SCHEMAS.map((s) => `--schema=${s}`),
          ...ROWS_LEFT_OUT.map((t) => `--exclude-table-data=${t}`),
          "--no-password",
        ],
        { env: childEnv(pgEnv(config.databaseUrl)), stdoutFd: fd },
      );
    } catch {
      throw new BackupError(`cannot run ${config.pgDumpBin}`);
    } finally {
      closeSync(fd);
    }
    if (result.code !== 0) {
      const detail = result.stderr ? `: ${result.stderr.split("\n").slice(-3).join(" | ")}` : "";
      throw new BackupError(`pg_dump exited with code ${result.code}${detail}`);
    }
    const size = (await stat(file)).size;
    if (size < config.minBytes)
      throw new BackupError(`dump is ${size} bytes, below the minimum of ${config.minBytes}`);
    const bytes = new Uint8Array(await readFile(file));
    if (!MAGIC.every((b, i) => bytes[i] === b))
      throw new BackupError("dump is not a custom-format archive");
    return bytes;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Deletes backups older than `keepDays` before `now` (a backup exactly at the cutoff stays),
 * except the newest one that verifies. Unverified leftovers age out the same way. Every deletion
 * is tried; if any fails the call throws afterwards.
 */
export async function pruneBackups(
  store: BlobStore,
  now: Date,
  keepDays: number,
  log: (line: string) => void = () => {},
): Promise<string[]> {
  const entries = await listBackups(store);
  const { found } = await findNewestVerified(store, entries);
  const cutoff = now.getTime() - keepDays * DAY_MS;
  const deleted: string[] = [];
  const failed: string[] = [];
  for (const entry of entries) {
    if (entry.stamp.getTime() >= cutoff) continue;
    if (found && entry.dumpKey === found.entry.dumpKey) continue;
    for (const key of [entry.dumpKey, entry.manifestKey]) {
      try {
        await store.delete(key);
        deleted.push(key);
      } catch {
        failed.push(key);
      }
    }
  }
  if (deleted.length > 0) log(`retention: deleted ${deleted.length} object(s)`);
  if (failed.length > 0)
    throw new BackupError(
      `retention failed to delete ${failed.length} object(s): ${failed.join(", ")}`,
    );
  return deleted;
}

/**
 * One backup run: dump, upload the dump, upload its manifest, confirm the new backup verifies,
 * then apply retention. Throws on any failure; a failed run leaves no new backup that verifies and
 * never touches the previous ones.
 */
export async function runBackup(config: BackupConfig, deps: BackupDeps): Promise<BackupOutcome> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const { store } = deps;

  const facts = await readSourceFacts(config.databaseUrl);
  const dump = await dumpToBytes(config);

  const startedAt = now();
  const dumpKey = dumpKeyFor(startedAt);
  const manifestKey = manifestKeyFor(dumpKey);
  if (stampOfKey(dumpKey) === null) throw new BackupError("could not build a dump key");
  const manifest: Manifest = {
    version: 1,
    dumpKey,
    createdAt: startedAt.toISOString(),
    bytes: dump.byteLength,
    sha256: sha256Hex(dump),
    postgresVersion: facts.postgresVersion,
    migrationLevel: facts.migrationLevel,
    migrationHash: facts.migrationHash,
  };

  try {
    await store.put(dumpKey, dump, { contentType: "application/octet-stream" });
    await store.put(manifestKey, manifestBytes(manifest), { contentType: "application/json" });
    const check = await verifyBackup(store, { dumpKey, manifestKey });
    if (!check.ok) throw new BackupError(`uploaded backup does not verify: ${check.reason}`);
  } catch (error) {
    // Best effort: take down what this run wrote so no half-written backup is left behind
    for (const key of [manifestKey, dumpKey]) await store.delete(key).catch(() => {});
    throw error instanceof BackupError
      ? error
      : new BackupError(`upload failed: ${errorName(error)}`);
  }
  log(`backup ok: ${dumpKey} (${manifest.bytes} bytes, sha256 ${manifest.sha256})`);

  const pruned = await pruneBackups(store, startedAt, config.keepDays, log);
  return { dumpKey, manifest, pruned };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.message || error.name : "unknown error";
}
