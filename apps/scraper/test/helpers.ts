import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createDb, type Db } from "@whenture/db";
import postgres, { type Sql } from "postgres";
import { afterAll, inject } from "vitest";
import { addDays, manilaDay, manilaInstant } from "../src/dates.ts";
import type { MemoryReaders } from "../src/jobs/memory.ts";

/** The owner (superuser in the test container): fixtures and assertions. */
export function ownerSql(): Sql {
  const sql = postgres(inject("db").ownerUrl, { max: 2, onnotice: () => {} });
  afterAll(async () => {
    await sql.end();
  });
  return sql;
}

/** The scraper's own pool, logged in as a member of whenture_scraper. */
export function scraperDb(): Db {
  const db = createDb(inject("db").scraperUrl, { max: 3, role: "scraper" });
  afterAll(async () => {
    await db.$client.end();
  });
  return db;
}

const seedScript = fileURLToPath(
  new URL("../../../packages/db/seed/watchlist.ts", import.meta.url),
);

/** Seeds the watchlist with packages/db's own seed script (`pnpm db:seed`), as the owner. */
export function seedWatchlist(): void {
  const result = spawnSync(process.execPath, [seedScript], {
    env: { ...process.env, OWNER_DATABASE_URL: inject("db").ownerUrl },
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`seed failed: ${result.stderr}`);
}

/** A Manila time on a given day, `HH:MM`. */
export function manilaAt(day: string, hhmm: string): Date {
  const [h = "0", m = "0"] = hhmm.split(":");
  return manilaInstant(day, Number(h) * 60 + Number(m));
}

/** Yesterday (Manila) at `hhmm`: inside the windows and safely in the past, so jobs fall due. */
export function yesterdayAt(hhmm: string): Date {
  return manilaAt(addDays(manilaDay(new Date()), -1), hhmm);
}

export function fakeReaders(values: {
  host?: number | null;
  cgroup?: number | null;
  rss?: number;
}): MemoryReaders {
  return {
    hostAvailableMb: async () => (values.host === undefined ? 8000 : values.host),
    containerUsageMb: async () => (values.cgroup === undefined ? 300 : values.cgroup),
    processRssMb: () => values.rss ?? 120,
  };
}

export const sequence = (values: number[]): (() => number) => {
  let i = 0;
  return () => values[i++ % values.length] ?? 0;
};
