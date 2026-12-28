import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import * as schema from "./schema.ts";

/** Which process the connection belongs to; shows up as application_name in pg_stat_activity. */
export type DbRole = "owner" | "api" | "worker" | "scraper" | "analytics" | "notebook";

export type CreateDbOptions = {
  /** Pool size. Keep it small: the home server allows 20 connections in total. */
  max?: number;
  role: DbRole;
  /** Called with the SQL text of every statement sent, so a test can count queries. */
  onQuery?: (text: string) => void;
};

export type Db = PostgresJsDatabase<typeof schema> & { $client: Sql };

/**
 * A Drizzle database over a postgres.js pool. The login user in `url` decides the privileges;
 * `role` only labels the connections. Call `db.$client.end()` to close the pool.
 */
export function createDb(url: string, options: CreateDbOptions): Db {
  const client = postgres(url, {
    max: options.max ?? 5,
    connection: { application_name: `whenture-${options.role}` },
    onnotice: () => {},
    // Load the enum and array types on the pool's first connection. By default postgres.js 4 loads
    // them when a query first needs one, and with no idle connection it opens an extra one that
    // `max` does not count.
    eager_types: true,
    ...(options.onQuery ? { debug: (_connection, query) => options.onQuery?.(query) } : {}),
  });
  return drizzle({ client, schema });
}
