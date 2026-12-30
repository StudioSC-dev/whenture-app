import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { S3BlobStore } from "@whenture/adapters/s3-blob";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BackupConfig,
  DEFAULT_KEEP_DAYS,
  DEFAULT_MIN_BYTES,
  DUMP_SCHEMAS,
  parseBackupConfig,
  pruneBackups,
  runBackup,
} from "../src/index.ts";
import { listBackups, manifestKeyFor } from "../src/keys.ts";
import { manifestSchema, sha256Hex, verifyBackup } from "../src/manifest.ts";
import { fakeTool } from "./support/fake-tools.ts";
import {
  BIN_DIR,
  commandEnv,
  countingRelay,
  FaultyStore,
  keysUnder,
  PG_DUMP,
  PG_RESTORE,
  plantFlightRows,
  REPO_ROOT,
  type SourceDb,
  seedBackup,
  startSourceDb,
  startTestS3,
  type TestS3Server,
} from "./support/fixtures.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2027-03-15T03:17:00Z");

let source: SourceDb;
let s3: TestS3Server;
const tools: string[] = [];

beforeAll(async () => {
  [source, s3] = await Promise.all([startSourceDb(), startTestS3()]);
});

afterAll(async () => {
  await Promise.all([source?.stop(), s3?.stop()]);
  await Promise.all(tools.map((t) => rm(dirname(t), { recursive: true, force: true })));
});

async function freshStore(): Promise<{ store: S3BlobStore; bucket: TestS3Server["config"] }> {
  const bucket = await s3.newBucket();
  return { store: new S3BlobStore(bucket), bucket };
}

function configFor(
  bucket: TestS3Server["config"],
  overrides: Partial<Record<string, string>> = {},
): BackupConfig {
  return parseBackupConfig(
    commandEnv(bucket, {
      BACKUP_DATABASE_URL: source.backupUrl,
      PG_DUMP_BIN: PG_DUMP,
      ...overrides,
    } as Record<string, string>),
  );
}

async function runCli(
  script: string,
  env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`${BIN_DIR}${script}`], { env, cwd: REPO_ROOT });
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

/** Every backup in the store that verifies, by dump key. */
async function verifiedKeys(store: S3BlobStore): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await listBackups(store)) {
    if ((await verifyBackup(store, entry)).ok) out.push(entry.dumpKey);
  }
  return out;
}

/** What `pg_restore --list` shows is in a custom-format archive. */
function archiveListing(dump: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(PG_RESTORE, ["--list"], { stdio: ["pipe", "pipe", "inherit"] });
    let text = "";
    child.stdout.on("data", (c: Buffer) => {
      text += c.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(text) : reject(new Error(`list ${code}`))));
    child.stdin.end(dump);
  });
}

/** The `schema.table` names a listing has an entry of one kind for, sorted. */
function listed(listing: string, kind: "TABLE" | "TABLE DATA"): string[] {
  const entry = new RegExp(`^\\d+; \\d+ \\d+ ${kind} (?!DATA |ATTACH )(\\S+) (\\S+) `, "gm");
  return [...listing.matchAll(entry)].map((m) => `${m[1]}.${m[2]}`).sort();
}

/** Every table of the dumped schemas that holds rows of its own, sorted. */
async function tablesWithRows(url: string): Promise<string[]> {
  const sql = postgres(url, { max: 1 });
  try {
    const rows = await sql<{ t: string }[]>`
      SELECT n.nspname || '.' || c.relname AS t FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r' AND n.nspname = ANY(${[...DUMP_SCHEMAS]})`;
    return rows.map((r) => r.t).sort();
  } finally {
    await sql.end();
  }
}

/** Backs the source up and returns the archive's listing. */
async function backUpAndList(): Promise<string> {
  const { store, bucket } = await freshStore();
  try {
    const out = await runBackup(configFor(bucket), { store, now: () => NOW });
    expect(
      (await verifyBackup(store, { ...out, manifestKey: manifestKeyFor(out.dumpKey) })).ok,
    ).toBe(true);
    return await archiveListing((await store.get(out.dumpKey)) ?? new Uint8Array());
  } finally {
    store.destroy();
  }
}

/** The definition of `flight_lookup` is there, and of all tables only its rows are not. */
async function expectOnlyFlightLookupRowsLeftOut(listing: string): Promise<void> {
  const all = await tablesWithRows(source.ownerUrl);
  expect(all).toContain("app.flight_lookup");
  expect(all).toContain("app.flight_source_call");
  expect(listed(listing, "TABLE")).toContain("app.flight_lookup");
  expect(listed(listing, "TABLE DATA")).toEqual(all.filter((t) => t !== "app.flight_lookup"));
}

describe("backup leaves out flight lookup rows", () => {
  it("an empty flight_lookup backs up as before", async () => {
    const sql = postgres(source.ownerUrl, { max: 1 });
    try {
      await sql`DELETE FROM app.flight_lookup`;
    } finally {
      await sql.end();
    }
    await expectOnlyFlightLookupRowsLeftOut(await backUpAndList());
  });

  it("leaves out flight_lookup rows but keeps its table and every other table's rows", async () => {
    await plantFlightRows(source.ownerUrl);
    await expectOnlyFlightLookupRowsLeftOut(await backUpAndList());
  });
});

describe("backup writes and prunes", () => {
  it("the command exits 0 and writes one dump and one manifest with a matching sha256", async () => {
    const { store, bucket } = await freshStore();
    const result = await runCli("backup.ts", {
      ...commandEnv(bucket, {
        BACKUP_DATABASE_URL: source.backupUrl,
        PG_DUMP_BIN: PG_DUMP,
      }),
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("backup ok: backups/whenture-");

    const keys = await keysUnder(store);
    expect(keys).toHaveLength(2);
    const dumpKey = keys.find((k) => k.endsWith(".dump")) ?? "";
    expect(dumpKey).toMatch(/^backups\/whenture-\d{8}T\d{6}Z\.dump$/);
    expect(keys).toContain(manifestKeyFor(dumpKey));

    const dump = (await store.get(dumpKey)) ?? new Uint8Array();
    const manifest = manifestSchema.parse(
      JSON.parse(
        new TextDecoder().decode((await store.get(manifestKeyFor(dumpKey))) ?? new Uint8Array()),
      ),
    );
    expect(manifest.sha256).toBe(sha256Hex(dump));
    expect(manifest.bytes).toBe(dump.byteLength);
    expect(dump.byteLength).toBeGreaterThan(DEFAULT_MIN_BYTES);
    store.destroy();
  });

  it("writes a custom-format archive and records the source version and migration level", async () => {
    const { store, bucket } = await freshStore();
    const out = await runBackup(configFor(bucket), { store, now: () => NOW });
    expect(out.dumpKey).toBe("backups/whenture-20270315T031700Z.dump");

    const dump = (await store.get(out.dumpKey)) ?? new Uint8Array();
    expect(new TextDecoder().decode(dump.subarray(0, 5))).toBe("PGDMP");
    // pg_restore --list reads a custom-format archive and shows what is in it
    const listing = await archiveListing(dump);
    expect(listing).toContain("TABLE app trip");
    expect(listing).toContain("TABLE prices destination");
    expect(listing).toContain("__drizzle_migrations");

    const sql = postgres(source.ownerUrl, { max: 1 });
    try {
      const [v] = await sql<{ v: string }[]>`SELECT current_setting('server_version') AS v`;
      const [n] = await sql<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
      expect(out.manifest.postgresVersion).toBe(v?.v);
      expect(out.manifest.postgresVersion).toMatch(/^18\./);
      expect(out.manifest.migrationLevel).toBe(n?.n);
      const files = readdirSync(new URL("../../db/migrations/", import.meta.url)).filter((f) =>
        f.endsWith(".sql"),
      );
      expect(out.manifest.migrationLevel).toBe(files.length);
    } finally {
      await sql.end();
    }
    expect(out.manifest.bytes).toBe(dump.byteLength);
    expect(out.manifest.createdAt).toBe(NOW.toISOString());
    expect(DUMP_SCHEMAS).toEqual(["app", "prices", "drizzle"]);
    store.destroy();
  });

  /** Ages in days before NOW at which a fixture backup is seeded. */
  const AGES = [45, 31, 30, 29, 10, 3];

  async function seedAges(store: S3BlobStore): Promise<Map<number, string>> {
    const keys = new Map<number, string>();
    for (const age of AGES)
      keys.set(age, await seedBackup(store, new Date(NOW.getTime() - age * DAY)));
    return keys;
  }

  it("with the 30-day default, keeps backups at or younger than the cutoff and deletes older ones", async () => {
    expect(DEFAULT_KEEP_DAYS).toBe(30);
    const { store, bucket } = await freshStore();
    const seeded = await seedAges(store);
    const out = await runBackup(configFor(bucket), { store, now: () => NOW });
    const left = new Set(await keysUnder(store, "backups/"));
    for (const age of [30, 29, 10, 3]) {
      expect(left.has(seeded.get(age) ?? "x"), `${age} days old stays`).toBe(true);
      expect(left.has(manifestKeyFor(seeded.get(age) ?? "x"))).toBe(true);
    }
    for (const age of [45, 31]) {
      expect(left.has(seeded.get(age) ?? "x"), `${age} days old goes`).toBe(false);
      expect(left.has(manifestKeyFor(seeded.get(age) ?? "x"))).toBe(false);
    }
    expect(left.has(out.dumpKey)).toBe(true);
    store.destroy();
  });

  it("with BACKUP_KEEP_DAYS=7, the same rule applies at 7 days", async () => {
    const { store, bucket } = await freshStore();
    const seeded = await seedBackup(store, new Date(NOW.getTime() - 7 * DAY));
    const older = await seedBackup(store, new Date(NOW.getTime() - 7 * DAY - 1000));
    const younger = await seedBackup(store, new Date(NOW.getTime() - 7 * DAY + 1000));
    await runBackup(configFor(bucket, { BACKUP_KEEP_DAYS: "7" }), { store, now: () => NOW });
    const left = new Set(await keysUnder(store, "backups/"));
    expect(left.has(seeded)).toBe(true);
    expect(left.has(younger)).toBe(true);
    expect(left.has(older)).toBe(false);
    expect(left.has(manifestKeyFor(older))).toBe(false);
    store.destroy();
  });

  it("always keeps the newest verified backup, even when it is older than the cutoff", async () => {
    const { store } = await freshStore();
    const oldest = await seedBackup(store, new Date(NOW.getTime() - 90 * DAY));
    const newestVerified = await seedBackup(store, new Date(NOW.getTime() - 40 * DAY));
    const newerBadManifest = await seedBackup(
      store,
      new Date(NOW.getTime() - 35 * DAY),
      "mismatch",
    );
    const newerNoManifest = await seedBackup(store, new Date(NOW.getTime() - 32 * DAY), "missing");
    await pruneBackups(store, NOW, 30);
    const left = new Set(await keysUnder(store, "backups/"));
    expect(left.has(newestVerified)).toBe(true);
    expect(left.has(manifestKeyFor(newestVerified))).toBe(true);
    expect(left.has(oldest)).toBe(false);
    // Unverified leftovers older than the cutoff age out like anything else
    expect(left.has(newerBadManifest)).toBe(false);
    expect(left.has(newerNoManifest)).toBe(false);
    expect(await verifiedKeys(store)).toEqual([newestVerified]);
    store.destroy();
  });
});

describe("backup fails loudly", () => {
  const PREVIOUS = new Date(NOW.getTime() - DAY);

  async function withPrevious() {
    const { store, bucket } = await freshStore();
    const previous = await seedBackup(store, PREVIOUS);
    return { store, bucket, previous };
  }

  async function expectOnlyPreviousSurvives(store: S3BlobStore, previous: string) {
    expect(await verifiedKeys(store)).toEqual([previous]);
    expect(await store.get(previous)).not.toBeNull();
  }

  it("an unreachable database fails, via the command too", async () => {
    const { store, bucket, previous } = await withPrevious();
    const down = "postgres://backup_test:x@127.0.0.1:1/whenture";
    await expect(
      runBackup(configFor(bucket, { BACKUP_DATABASE_URL: down }), { store, now: () => NOW }),
    ).rejects.toThrow(/cannot read the source database/);
    const cli = await runCli(
      "backup.ts",
      commandEnv(bucket, { BACKUP_DATABASE_URL: down, PG_DUMP_BIN: PG_DUMP }),
    );
    expect(cli.code).toBe(1);
    expect(cli.stderr).not.toContain("backup_test:x");
    await expectOnlyPreviousSurvives(store, previous);
    store.destroy();
  });

  it("a URL whose query names another database is refused before a connection or pg_dump", async () => {
    const { store, bucket, previous } = await withPrevious();
    const network = await countingRelay(new URL(source.backupUrl));
    const marker = join(await mkdtemp(join(tmpdir(), "whenture-marker-")), "ran");
    const spy = await fakeTool("pg_dump", `touch ${marker}; exit 1`);
    tools.push(spy);
    try {
      const run = await runCli(
        "backup.ts",
        commandEnv(bucket, {
          BACKUP_DATABASE_URL: `${network.url}?dbname=whenture`,
          PG_DUMP_BIN: spy,
        }),
      );
      expect(existsSync(marker)).toBe(false);
      expect(network.opened()).toBe(0);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("BACKUP_DATABASE_URL must not set dbname ");
      expect(run.stderr).not.toContain(new URL(source.backupUrl).password);
      await expectOnlyPreviousSurvives(store, previous);
    } finally {
      await network.close();
      await rm(dirname(marker), { recursive: true, force: true });
      store.destroy();
    }
  });

  it("a pg_dump that writes partial output and exits non-zero fails", async () => {
    const { store, bucket, previous } = await withPrevious();
    const bin = await fakeTool(
      "pg_dump",
      `head -c 40000 /dev/zero | tr '\\0' 'P'; echo boom >&2; exit 3`,
    );
    tools.push(bin);
    await expect(
      runBackup(configFor(bucket, { PG_DUMP_BIN: bin }), { store, now: () => NOW }),
    ).rejects.toThrow(/pg_dump exited with code 3/);
    await expectOnlyPreviousSurvives(store, previous);
    store.destroy();
  });

  it("a dump upload failure fails and leaves no new verified backup", async () => {
    const { store, bucket, previous } = await withPrevious();
    const faulty = new FaultyStore(store);
    faulty.failPut = (key) => key.endsWith(".dump");
    await expect(runBackup(configFor(bucket), { store: faulty, now: () => NOW })).rejects.toThrow(
      /upload failed/,
    );
    await expectOnlyPreviousSurvives(store, previous);
    store.destroy();
  });

  it("a manifest upload failure fails and leaves no new verified backup", async () => {
    const { store, bucket, previous } = await withPrevious();
    const faulty = new FaultyStore(store);
    faulty.failPut = (key) => key.endsWith(".manifest.json");
    await expect(runBackup(configFor(bucket), { store: faulty, now: () => NOW })).rejects.toThrow(
      /upload failed/,
    );
    await expectOnlyPreviousSurvives(store, previous);
    store.destroy();
  });

  it("a dump below the documented minimum size fails", async () => {
    expect(DEFAULT_MIN_BYTES).toBeGreaterThan(0);
    const { store, bucket, previous } = await withPrevious();
    const tiny = DEFAULT_MIN_BYTES - 1;
    const bin = await fakeTool("pg_dump", `printf 'PGDMP'; head -c ${tiny - 5} /dev/zero`);
    tools.push(bin);
    await expect(
      runBackup(configFor(bucket, { PG_DUMP_BIN: bin }), { store, now: () => NOW }),
    ).rejects.toThrow(/below the minimum/);
    await expectOnlyPreviousSurvives(store, previous);
    store.destroy();
  });

  it("a dump that is not a custom-format archive fails", async () => {
    const { store, bucket, previous } = await withPrevious();
    const bin = await fakeTool("pg_dump", `head -c 40000 /dev/zero`);
    tools.push(bin);
    await expect(
      runBackup(configFor(bucket, { PG_DUMP_BIN: bin }), { store, now: () => NOW }),
    ).rejects.toThrow(/not a custom-format archive/);
    await expectOnlyPreviousSurvives(store, previous);
    store.destroy();
  });

  it("a retention deletion failure fails, with the newest verified backup still present", async () => {
    const { store, bucket } = await freshStore();
    const stale = await seedBackup(store, new Date(NOW.getTime() - 60 * DAY));
    const faulty = new FaultyStore(store);
    faulty.failDelete = (key) => key === stale;
    await expect(runBackup(configFor(bucket), { store: faulty, now: () => NOW })).rejects.toThrow(
      /retention failed to delete/,
    );
    const newest = "backups/whenture-20270315T031700Z.dump";
    expect(await verifiedKeys(store)).toContain(newest);
    expect(await store.get(stale)).not.toBeNull();
    store.destroy();
  });

  it("settings errors name the setting and never print a value", () => {
    const env = commandEnv(s3.config, { BACKUP_DATABASE_URL: "mysql://u:hunter2-pass@h/db" });
    let message = "";
    try {
      parseBackupConfig(env);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("BACKUP_DATABASE_URL");
    expect(message).not.toContain("hunter2-pass");
    expect(() =>
      parseBackupConfig({ ...env, BACKUP_DATABASE_URL: source.backupUrl, BACKUP_KEEP_DAYS: "0" }),
    ).toThrow(/BACKUP_KEEP_DAYS/);
    expect(() =>
      parseBackupConfig({ ...env, BACKUP_DATABASE_URL: source.backupUrl, BACKUP_S3_BUCKET: "" }),
    ).toThrow(/BACKUP_S3_BUCKET/);
  });
});
