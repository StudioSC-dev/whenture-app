import { databaseUrlOverride } from "@whenture/config/database-url";
import { loadEnv, z } from "@whenture/config/env";

const postgresUrl = z
  .string()
  .regex(/^postgres(ql)?:\/\//, "must be a postgres:// or postgresql:// URL");

/**
 * The owner connection used by db:migrate, db:roles, db:seed and db:reset. Only these scripts
 * read it; app processes log in with their own roles and never run migrations.
 */
export function ownerDatabaseUrl(env: Record<string, string | undefined> = process.env): string {
  return loadEnv(z.object({ OWNER_DATABASE_URL: postgresUrl }), { env }).OWNER_DATABASE_URL;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function devRefusal(
  url: string,
  env: Record<string, string | undefined>,
  action: string,
): string | null {
  if (env.WHENTURE_ENV !== "dev") {
    return `WHENTURE_ENV must be set to dev to ${action}`;
  }
  const override = databaseUrlOverride(url);
  if (override !== null) return `refusing to ${action}: OWNER_DATABASE_URL ${override}`;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return "OWNER_DATABASE_URL is not a valid URL";
  }
  if (!LOCAL_HOSTS.has(host)) {
    return `refusing to ${action} on ${host}: only localhost is treated as dev`;
  }
  return null;
}

/**
 * db:reset drops every table. It only runs when WHENTURE_ENV is exactly "dev" and the owner URL
 * points at this machine (the dev compose file publishes Postgres on localhost). Returns the
 * reason it refuses, or null when the reset may go ahead.
 */
export function resetRefusal(url: string, env: Record<string, string | undefined>): string | null {
  return devRefusal(url, env, "reset a database");
}

/** db:dev-api creates a login and a user; same guard as db:reset. */
export function devApiRefusal(url: string, env: Record<string, string | undefined>): string | null {
  return devRefusal(url, env, "set up the dev API login on a database");
}

/** db:seed-mock writes made-up prices; same guard as db:reset. */
export function mockSeedRefusal(
  url: string,
  env: Record<string, string | undefined>,
): string | null {
  return devRefusal(url, env, "seed mock prices into a database");
}
