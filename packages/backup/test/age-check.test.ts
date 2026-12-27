import { MemoryBlobStore } from "@whenture/ports/fakes";
import { describe, expect, it } from "vitest";
import {
  BackupAgeError,
  checkBackupAge,
  DEFAULT_MAX_AGE_HOURS,
  parseAgeCheckConfig,
} from "../src/index.ts";
import { seedBackup } from "./support/fixtures.ts";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2027-03-15T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * HOUR);

async function failure(promise: Promise<unknown>): Promise<BackupAgeError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BackupAgeError) return error;
    throw error;
  }
  throw new Error("expected the age check to fail");
}

describe("backup age check", () => {
  it("defaults to 26 hours", () => {
    expect(DEFAULT_MAX_AGE_HOURS).toBe(26);
    const config = parseAgeCheckConfig({
      BACKUP_S3_ENDPOINT: "http://127.0.0.1:9000",
      BACKUP_S3_REGION: "r",
      BACKUP_S3_BUCKET: "bucket-name",
      BACKUP_S3_ACCESS_KEY_ID: "a",
      BACKUP_S3_SECRET_ACCESS_KEY: "b",
    });
    expect(config.maxAgeHours).toBe(26);
    expect(() =>
      parseAgeCheckConfig({ BACKUP_MAX_AGE_HOURS: "soon", BACKUP_S3_REGION: "r" }),
    ).toThrow(/BACKUP_MAX_AGE_HOURS/);
  });

  it("passes when the newest verified backup is within the default 26 hours", async () => {
    const store = new MemoryBlobStore();
    const key = await seedBackup(store, hoursAgo(25));
    const out = await checkBackupAge(store, DEFAULT_MAX_AGE_HOURS, NOW);
    expect(out.dumpKey).toBe(key);
    expect(out.ageHours).toBe(25);
  });

  it("fails past the default 26 hours, naming the reason", async () => {
    const store = new MemoryBlobStore();
    await seedBackup(store, hoursAgo(27));
    const error = await failure(checkBackupAge(store, DEFAULT_MAX_AGE_HOURS, NOW));
    expect(error.reason).toBe("too-old");
    expect(error.message).toMatch(/27\.0 hours old, over the limit of 26 hours/);
  });

  it("honours a configured limit in both directions", async () => {
    const store = new MemoryBlobStore();
    await seedBackup(store, hoursAgo(40));
    await expect(checkBackupAge(store, 48, NOW)).resolves.toMatchObject({ ageHours: 40 });
    const error = await failure(checkBackupAge(store, 12, NOW));
    expect(error.reason).toBe("too-old");
    expect(error.message).toContain("limit of 12 hours");
  });

  it("passes when a newer dump has a missing manifest", async () => {
    const store = new MemoryBlobStore();
    const good = await seedBackup(store, hoursAgo(20));
    await seedBackup(store, hoursAgo(2), "missing");
    expect((await checkBackupAge(store, 26, NOW)).dumpKey).toBe(good);
  });

  it("passes when a newer dump has a mismatched manifest", async () => {
    const store = new MemoryBlobStore();
    const good = await seedBackup(store, hoursAgo(20));
    await seedBackup(store, hoursAgo(2), "mismatch");
    expect((await checkBackupAge(store, 26, NOW)).dumpKey).toBe(good);
  });

  it("fails when there are no dumps", async () => {
    const store = new MemoryBlobStore();
    await store.put("files/not-a-backup.txt", new Uint8Array([1]));
    const error = await failure(checkBackupAge(store, 26, NOW));
    expect(error.reason).toBe("no-backups");
    expect(error.message).toMatch(/no backups found/);
  });

  it("fails when no backup verifies, and says why", async () => {
    const store = new MemoryBlobStore();
    await seedBackup(store, hoursAgo(1), "missing");
    await seedBackup(store, hoursAgo(3), "mismatch");
    const error = await failure(checkBackupAge(store, 26, NOW));
    expect(error.reason).toBe("none-verify");
    expect(error.message).toMatch(/no backup verifies \(2 found\)/);
    expect(error.message).toMatch(/manifest .* is missing/);
    expect(error.message).toMatch(/sha256 does not match/);
  });

  it("a corrupt dump whose size changed does not verify", async () => {
    const store = new MemoryBlobStore();
    const key = await seedBackup(store, hoursAgo(1));
    await store.put(key, new Uint8Array([1, 2, 3]));
    const error = await failure(checkBackupAge(store, 26, NOW));
    expect(error.reason).toBe("none-verify");
    expect(error.message).toMatch(/size does not match/);
  });
});
