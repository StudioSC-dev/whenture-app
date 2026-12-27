import type { BlobStore } from "@whenture/ports";

export const BACKUP_PREFIX = "backups/";
const DUMP_RE = /^backups\/whenture-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.dump$/;
const MANIFEST_RE =
  /^backups\/whenture-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.manifest\.json$/;

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** `backups/whenture-<UTC timestamp>.dump`, the timestamp written as YYYYMMDDTHHMMSSZ. */
export function dumpKeyFor(when: Date): string {
  const stamp =
    `${pad(when.getUTCFullYear(), 4)}${pad(when.getUTCMonth() + 1)}${pad(when.getUTCDate())}` +
    `T${pad(when.getUTCHours())}${pad(when.getUTCMinutes())}${pad(when.getUTCSeconds())}Z`;
  return `${BACKUP_PREFIX}whenture-${stamp}.dump`;
}

export function manifestKeyFor(dumpKey: string): string {
  return dumpKey.replace(/\.dump$/, ".manifest.json");
}

function stampOf(match: RegExpExecArray): Date {
  const [, y, mo, d, h, mi, s] = match.map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return new Date(Date.UTC(y, mo - 1, d, h, mi, s));
}

/** The time written in a dump or manifest key, or null when the key is neither. */
export function stampOfKey(key: string): Date | null {
  const match = DUMP_RE.exec(key) ?? MANIFEST_RE.exec(key);
  return match ? stampOf(match) : null;
}

export type BackupEntry = {
  stamp: Date;
  dumpKey: string;
  manifestKey: string;
  hasDump: boolean;
  hasManifest: boolean;
};

/** Every backup in the store, grouped by timestamp, newest first. Other keys are ignored. */
export async function listBackups(store: BlobStore): Promise<BackupEntry[]> {
  const byStamp = new Map<number, BackupEntry>();
  for await (const key of store.list(BACKUP_PREFIX)) {
    const stamp = stampOfKey(key);
    if (!stamp) continue;
    const dumpKey = key.endsWith(".dump") ? key : key.replace(/\.manifest\.json$/, ".dump");
    const entry = byStamp.get(stamp.getTime()) ?? {
      stamp,
      dumpKey,
      manifestKey: manifestKeyFor(dumpKey),
      hasDump: false,
      hasManifest: false,
    };
    if (key === dumpKey) entry.hasDump = true;
    else entry.hasManifest = true;
    byStamp.set(stamp.getTime(), entry);
  }
  return [...byStamp.values()].sort((a, b) => b.stamp.getTime() - a.stamp.getTime());
}
