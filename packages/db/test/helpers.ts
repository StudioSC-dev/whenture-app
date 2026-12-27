import postgres, { type Sql } from "postgres";
import { afterAll, inject } from "vitest";

/** A small pool for one login, closed when the file finishes. */
export function connect(which: "ownerUrl" | "scraperUrl" | "analyticsUrl" | "apiUrl"): Sql {
  const sql = postgres(inject("db")[which], { max: 2, onnotice: () => {} });
  afterAll(async () => {
    await sql.end();
  });
  return sql;
}
