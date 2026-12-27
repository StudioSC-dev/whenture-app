import { parseS3BlobConfig, type S3BlobConfig } from "@whenture/adapters/s3-blob";
import type { BlobStore } from "@whenture/ports";
import { type Env, parseSettings, wholeNumber } from "./env.ts";
import { listBackups } from "./keys.ts";
import { findNewestVerified } from "./manifest.ts";

export const DEFAULT_MAX_AGE_HOURS = 26;
const HOUR_MS = 60 * 60 * 1000;

export type AgeCheckConfig = { maxAgeHours: number; s3: S3BlobConfig };

/** Settings: BACKUP_S3_* (the backup bucket) and BACKUP_MAX_AGE_HOURS (default 26). */
export function parseAgeCheckConfig(env: Env): AgeCheckConfig {
  const s = parseSettings(env, {
    BACKUP_MAX_AGE_HOURS: wholeNumber(1).optional().default(DEFAULT_MAX_AGE_HOURS),
  });
  return { maxAgeHours: s.BACKUP_MAX_AGE_HOURS, s3: parseS3BlobConfig(env, "BACKUP_S3_") };
}

export type AgeCheckReason = "no-backups" | "none-verify" | "too-old";

export class BackupAgeError extends Error {
  readonly reason: AgeCheckReason;

  constructor(reason: AgeCheckReason, message: string) {
    super(message);
    this.name = "BackupAgeError";
    this.reason = reason;
  }
}

export type AgeCheckOutcome = { dumpKey: string; ageHours: number };

/**
 * Passes when the newest backup that verifies is at most `maxAgeHours` old. A newer dump with a
 * missing or mismatched manifest does not count and does not fail the check by itself.
 */
export async function checkBackupAge(
  store: BlobStore,
  maxAgeHours: number,
  now: Date = new Date(),
): Promise<AgeCheckOutcome> {
  const entries = await listBackups(store);
  if (entries.length === 0)
    throw new BackupAgeError("no-backups", "no backups found under backups/");
  const { found, skipped } = await findNewestVerified(store, entries);
  if (!found) {
    const why = skipped.map((s) => s.reason).join("; ");
    throw new BackupAgeError("none-verify", `no backup verifies (${entries.length} found): ${why}`);
  }
  const ageHours = (now.getTime() - found.entry.stamp.getTime()) / HOUR_MS;
  if (ageHours > maxAgeHours)
    throw new BackupAgeError(
      "too-old",
      `newest verified backup ${found.entry.dumpKey} is ${ageHours.toFixed(1)} hours old, over the limit of ${maxAgeHours} hours`,
    );
  return { dumpKey: found.entry.dumpKey, ageHours };
}
