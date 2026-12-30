import { randomBytes } from "node:crypto";
import { type AddressInfo, connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { startTestS3, type TestS3Server } from "@whenture/adapters/testing";
import { startTestDatabase, type TestDatabase } from "@whenture/db/testing";
import type { BlobStore } from "@whenture/ports";
import postgres from "postgres";
import { dumpKeyFor, manifestKeyFor } from "../../src/keys.ts";
import { type Manifest, manifestBytes, sha256Hex } from "../../src/manifest.ts";

export { startTestS3, type TestS3Server };

/** Wrapper scripts that run the PostgreSQL 18 client tools from the postgres:18 image. */
export const PG_DUMP = fileURLToPath(new URL("../../pg18/pg_dump", import.meta.url));
export const PG_RESTORE = fileURLToPath(new URL("../../pg18/pg_restore", import.meta.url));
export const BIN_DIR = fileURLToPath(new URL("../../src/bin/", import.meta.url));
export const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

export const FIXTURE_USER = "00000000-0000-7000-8000-000000000a01";
export const FIXTURE_TRIPS = [
  ["00000000-0000-7000-8000-000000000b01", "Tokyo in spring"],
  ["00000000-0000-7000-8000-000000000b02", "Kyoto in autumn"],
  ["00000000-0000-7000-8000-000000000b03", "Cebu long weekend"],
] as const;

export type SourceDb = TestDatabase & {
  /** The backup login (a member of whenture_backup). */
  backupUrl: string;
};

export function withLogin(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  return u.toString();
}

/** A migrated Postgres 18 with roles, fixture rows in the app schemas, and a backup login. */
export async function startSourceDb(): Promise<SourceDb> {
  const db = await startTestDatabase();
  const sql = postgres(db.ownerUrl, { max: 1, onnotice: () => {} });
  try {
    const password = randomBytes(12).toString("hex");
    await sql.unsafe(
      `CREATE ROLE backup_test LOGIN PASSWORD '${password}' IN ROLE whenture_backup`,
    );
    await sql`INSERT INTO app.app_user (id, email) VALUES (${FIXTURE_USER}, 'fixture@example.test')`;
    for (const [id, title] of FIXTURE_TRIPS)
      await sql`INSERT INTO app.trip (id, owner_id, title) VALUES (${id}, ${FIXTURE_USER}, ${title})`;
    await sql`INSERT INTO prices.destination (name, country, airports, default_nights)
              VALUES ('Tokyo', 'JP', ARRAY['HND', 'NRT'], 5)`;
    return { ...db, backupUrl: withLogin(db.ownerUrl, "backup_test", password) };
  } catch (error) {
    await db.stop();
    throw error;
  } finally {
    await sql.end();
  }
}

/** One `app.flight_lookup` row (the fixture traveler's) and one `app.flight_source_call` row. */
export async function plantFlightRows(ownerUrl: string): Promise<void> {
  const sql = postgres(ownerUrl, { max: 1, onnotice: () => {} });
  try {
    await sql`INSERT INTO app.flight_lookup (user_id, flight_number, flight_date)
              VALUES (${FIXTURE_USER}, 'ZZ428', '2027-02-17')`;
    await sql`INSERT INTO app.flight_source_call (called_at) VALUES ('2027-02-10T01:02:03Z')`;
  } finally {
    await sql.end();
  }
}

/** A TCP relay to `target` that counts the connections opened through it. */
export async function countingRelay(target: URL) {
  let opened = 0;
  const server = createServer((client) => {
    opened += 1;
    const upstream = connect(Number(target.port), target.hostname);
    client.on("error", () => upstream.destroy()).pipe(upstream);
    upstream.on("error", () => client.destroy()).pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.toString(),
    opened: () => opened,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The environment a backup, age-check or restore command reads. */
export function commandEnv(
  s3: TestS3Server["config"],
  extra: Record<string, string>,
): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    BACKUP_S3_ENDPOINT: s3.endpoint,
    BACKUP_S3_REGION: s3.region,
    BACKUP_S3_BUCKET: s3.bucket,
    BACKUP_S3_ACCESS_KEY_ID: s3.accessKeyId,
    BACKUP_S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
    BACKUP_S3_FORCE_PATH_STYLE: String(s3.forcePathStyle),
    ...extra,
  };
}

/**
 * Writes a backup straight into a store. `manifest`: "ok" writes a manifest that verifies,
 * "missing" writes none, "mismatch" writes one whose sha256 is wrong.
 */
export async function seedBackup(
  store: BlobStore,
  when: Date,
  manifest: "ok" | "missing" | "mismatch" = "ok",
  size = 64,
): Promise<string> {
  const dumpKey = dumpKeyFor(when);
  const dump = new Uint8Array(randomBytes(size));
  await store.put(dumpKey, dump);
  if (manifest === "missing") return dumpKey;
  const body: Manifest = {
    version: 1,
    dumpKey,
    createdAt: when.toISOString(),
    bytes: dump.byteLength,
    sha256: manifest === "ok" ? sha256Hex(dump) : "0".repeat(64),
    postgresVersion: "18.0",
    migrationLevel: 1,
    migrationHash: "seed",
  };
  await store.put(manifestKeyFor(dumpKey), manifestBytes(body));
  return dumpKey;
}

export async function keysUnder(store: BlobStore, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for await (const key of store.list(prefix)) out.push(key);
  return out;
}

/** A store that fails the calls you choose, and passes the rest through. */
export class FaultyStore implements BlobStore {
  readonly capabilities: BlobStore["capabilities"];
  readonly #inner: BlobStore;
  failPut: (key: string) => boolean = () => false;
  failDelete: (key: string) => boolean = () => false;

  constructor(inner: BlobStore) {
    this.#inner = inner;
    this.capabilities = inner.capabilities;
  }

  async put(key: string, body: Uint8Array, opts?: { contentType?: string; gzip?: boolean }) {
    if (this.failPut(key)) throw new Error(`injected put failure for ${key}`);
    await this.#inner.put(key, body, opts);
  }

  get(key: string) {
    return this.#inner.get(key);
  }

  list(prefix: string) {
    return this.#inner.list(prefix);
  }

  async delete(key: string) {
    if (this.failDelete(key)) throw new Error(`injected delete failure for ${key}`);
    await this.#inner.delete(key);
  }
}
