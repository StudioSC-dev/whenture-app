import { createHash } from "node:crypto";
import type { BlobStore } from "@whenture/ports";
import { z } from "zod";
import { type BackupEntry, dumpKeyFor, manifestKeyFor } from "./keys.ts";

export const manifestSchema = z.object({
  version: z.literal(1),
  dumpKey: z.string(),
  createdAt: z.iso.datetime(),
  /** Exact size of the dump file in bytes. */
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** The source server's `server_version`, for example "18.1". */
  postgresVersion: z.string().min(1),
  /** How many migrations the source had applied, and the hash of the latest one. */
  migrationLevel: z.number().int().nonnegative(),
  migrationHash: z.string(),
});

export type Manifest = z.infer<typeof manifestSchema>;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function manifestBytes(manifest: Manifest): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
}

export type Verification =
  | { ok: true; manifest: Manifest; dump: Uint8Array }
  | { ok: false; reason: string };

/**
 * A backup verifies when its manifest parses, names this dump, and the dump's size and sha256
 * match. The dump is read whole into memory (the BlobStore port has no streaming read).
 */
export async function verifyBackup(
  store: BlobStore,
  entry: Pick<BackupEntry, "dumpKey" | "manifestKey">,
): Promise<Verification> {
  const manifestRaw = await store.get(entry.manifestKey);
  if (!manifestRaw) return { ok: false, reason: `manifest ${entry.manifestKey} is missing` };
  let parsed: ReturnType<typeof manifestSchema.safeParse>;
  try {
    parsed = manifestSchema.safeParse(JSON.parse(new TextDecoder().decode(manifestRaw)));
  } catch {
    return { ok: false, reason: `manifest ${entry.manifestKey} is not valid JSON` };
  }
  if (!parsed.success) return { ok: false, reason: `manifest ${entry.manifestKey} is malformed` };
  const manifest = parsed.data;
  if (manifest.dumpKey !== entry.dumpKey)
    return { ok: false, reason: `manifest ${entry.manifestKey} names a different dump` };
  const dump = await store.get(entry.dumpKey);
  if (!dump) return { ok: false, reason: `dump ${entry.dumpKey} is missing` };
  if (dump.byteLength !== manifest.bytes)
    return { ok: false, reason: `dump ${entry.dumpKey} size does not match its manifest` };
  if (sha256Hex(dump) !== manifest.sha256)
    return { ok: false, reason: `dump ${entry.dumpKey} sha256 does not match its manifest` };
  return { ok: true, manifest, dump };
}

export { dumpKeyFor, manifestKeyFor };

/**
 * The newest backup that verifies, scanning newest first and stopping at the first one. `skipped`
 * lists the newer ones that failed, with the reason.
 */
export async function findNewestVerified(
  store: BlobStore,
  entries: readonly BackupEntry[],
): Promise<{
  found: { entry: BackupEntry; manifest: Manifest; dump: Uint8Array } | null;
  skipped: { dumpKey: string; reason: string }[];
}> {
  const skipped: { dumpKey: string; reason: string }[] = [];
  for (const entry of entries) {
    const result = await verifyBackup(store, entry);
    if (result.ok)
      return { found: { entry, manifest: result.manifest, dump: result.dump }, skipped };
    skipped.push({ dumpKey: entry.dumpKey, reason: result.reason });
  }
  return { found: null, skipped };
}
