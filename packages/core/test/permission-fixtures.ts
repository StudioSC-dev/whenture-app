import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DENY_REASONS } from "../src/permissions.ts";

/** The shared cases, read straight from the repo (`packages/fixtures/permissions/`). */
export const fixturesDir = join(import.meta.dirname, "..", "..", "fixtures", "permissions");

/**
 * One case. `action`, `role`, `kind` and `sensitivity` are plain strings on purpose, so the
 * shared cases can carry unknown values that the policy must deny.
 */
export const permissionCaseSchema = z.strictObject({
  name: z.string().min(1),
  actor: z.strictObject({
    userId: z.string().nullable(),
    membership: z.strictObject({ tripId: z.string(), role: z.string() }).nullable(),
    shareLink: z.strictObject({ tripId: z.string() }).nullable(),
  }),
  action: z.string(),
  target: z.strictObject({
    tripId: z.string().nullable(),
    ownerUserId: z.string().nullable().optional(),
    userId: z.string().nullable().optional(),
    kind: z.string().optional(),
    sensitivity: z.string().optional(),
  }),
  expected: z.union([
    z.strictObject({ allowed: z.literal(true) }),
    z.strictObject({ allowed: z.literal(false), reason: z.enum(DENY_REASONS) }),
  ]),
});

export const permissionFileSchema = z.array(permissionCaseSchema).min(1);

export type PermissionCase = z.infer<typeof permissionCaseSchema>;

export interface LoadedCase extends PermissionCase {
  readonly file: string;
}

export function fixtureFiles(): string[] {
  return readdirSync(fixturesDir)
    .filter((name) => name.endsWith(".json"))
    .sort();
}

/** Reads and validates every fixture file; throws on the first invalid one. */
export function loadPermissionCases(): LoadedCase[] {
  return fixtureFiles().flatMap((file) => {
    const raw: unknown = JSON.parse(readFileSync(join(fixturesDir, file), "utf8"));
    return permissionFileSchema.parse(raw).map((c) => ({ ...c, file }));
  });
}
