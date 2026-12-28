import { databaseUrlOverride } from "@whenture/config/database-url";
import { z } from "zod";

/** A setting is missing or invalid. The message names the settings and never holds a value. */
export class BackupConfigError extends Error {
  readonly settings: readonly string[];

  constructor(settings: readonly string[], detail: string) {
    super(`Invalid backup settings: ${detail}`);
    this.name = "BackupConfigError";
    this.settings = settings;
  }
}

export type Env = Record<string, string | undefined>;

/** A blank value counts as unset. */
export function blank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/**
 * The PostgreSQL tools get this URL's own parts (`pgEnv`), so a query that names another database
 * would make the driver check one database and the tool use another.
 */
export const postgresUrl = z.string({ error: "is required" }).superRefine((v, ctx) => {
  const problem = /^postgres(ql)?:\/\//.test(v)
    ? databaseUrlOverride(v)
    : "must be a postgres:// or postgresql:// URL";
  if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
});

/** A whole number, written as digits, at least `min`. */
export function wholeNumber(min: number) {
  return z
    .string()
    .regex(/^\d+$/, "must be a whole number")
    .transform(Number)
    .refine((n) => Number.isSafeInteger(n) && n >= min, `must be at least ${min}`);
}

/** Parses the named settings and throws `BackupConfigError` naming every bad one, with no values. */
export function parseSettings<T extends z.ZodRawShape>(
  env: Env,
  shape: T,
): z.infer<z.ZodObject<T>> {
  const raw: Record<string, string | undefined> = {};
  for (const name of Object.keys(shape)) raw[name] = blank(env[name]);
  const parsed = z.object(shape).safeParse(raw);
  if (parsed.success) return parsed.data;
  const problems = new Map<string, string>();
  for (const issue of parsed.error.issues) {
    const name = String(issue.path[0] ?? "");
    if (!problems.has(name)) problems.set(name, issue.message);
  }
  throw new BackupConfigError(
    [...problems.keys()],
    [...problems].map(([name, message]) => `${name} ${message}`).join("; "),
  );
}

const SECRET_NAME = /SECRET|PASSWORD|DATABASE_URL|ACCESS_KEY|TOKEN/;

/** Removes secret values (and the password inside any URL) from text meant for a log or a screen. */
export function redactSecrets(text: string, env: Env): string {
  let out = text;
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value || !SECRET_NAME.test(name)) continue;
    secrets.add(value);
    try {
      const url = new URL(value);
      if (url.password) secrets.add(decodeURIComponent(url.password));
    } catch {
      // not a URL
    }
  }
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4) out = out.split(secret).join("[hidden]");
  }
  return out;
}
