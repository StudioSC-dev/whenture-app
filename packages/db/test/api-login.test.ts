import postgres from "postgres";
import { afterAll, describe, expect, inject, it } from "vitest";
import { createDb } from "../src/client.ts";
import { connect } from "./helpers.ts";

const owner = connect("ownerUrl");
const api = connect("apiUrl");

describe("api login", () => {
  it("api-login-permissions", async () => {
    const [member] = await owner<{ ok: boolean }[]>`
      SELECT pg_has_role('api_test', 'whenture_api', 'member') AS ok`;
    expect(member?.ok).toBe(true);
    await expect(api`SELECT count(*) FROM prices.window_score`).resolves.toHaveLength(1);
    await expect(api`SELECT count(*) FROM app.user_identity`).resolves.toHaveLength(1);
    const [destination] = await owner<{ id: string }[]>`
      INSERT INTO prices.destination (name, country, airports, default_nights)
      VALUES ('Api Login Test', 'ZZ', ARRAY['ZZZ'], 3) RETURNING id`;
    try {
      await expect(
        api`INSERT INTO prices.window_score (destination_id, month, score, reasons, history_days)
            VALUES (${destination?.id ?? ""}, '2027-01-01', 'good', '[]'::jsonb, 1)`,
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await owner`DELETE FROM prices.destination WHERE id = ${destination?.id ?? ""}`;
    }
  });
});

describe("query hook", () => {
  it("query-hook-count", async () => {
    const seen: string[] = [];
    const db = createDb(inject("db").apiUrl, { max: 1, role: "api", onQuery: (t) => seen.push(t) });
    try {
      // Warm the connection first, so type-fetching on connect is not counted.
      await db.$client`SELECT 1`;
      seen.length = 0;
      await db.$client`SELECT 1 AS a`;
      await db.$client`SELECT count(*) FROM prices.window_score`;
      await db.$client`SELECT count(*) FROM app.user_identity`;
      expect(seen).toEqual([
        "SELECT 1 AS a",
        "SELECT count(*) FROM prices.window_score",
        "SELECT count(*) FROM app.user_identity",
      ]);
    } finally {
      await db.$client.end();
    }
  });

  it("query-hook-omitted", async () => {
    const plain = createDb(inject("db").apiUrl, { max: 1, role: "api" });
    const hooked = createDb(inject("db").apiUrl, { max: 1, role: "api", onQuery: () => {} });
    try {
      const a = await plain.$client`SELECT 1 + 1 AS two, 'x'::text AS t`;
      const b = await hooked.$client`SELECT 1 + 1 AS two, 'x'::text AS t`;
      expect([...a]).toEqual([...b]);
      expect([...a]).toEqual([{ two: 2, t: "x" }]);
      const failing = (db: typeof plain) => db.$client`SELECT * FROM prices.no_such_table`;
      const errPlain = await failing(plain).catch((e: unknown) => e);
      const errHooked = await failing(hooked).catch((e: unknown) => e);
      expect(errPlain).toBeInstanceOf(postgres.PostgresError);
      expect(errPlain).toMatchObject({ code: "42P01" });
      expect(errHooked).toMatchObject({ code: "42P01", message: (errPlain as Error).message });
    } finally {
      await plain.$client.end();
      await hooked.$client.end();
    }
  });
});

describe("test logins", () => {
  it("existing-test-logins", async () => {
    for (const key of ["ownerUrl", "scraperUrl", "analyticsUrl"] as const) {
      const sql = postgres(inject("db")[key], { max: 1, onnotice: () => {} });
      afterAll(async () => {
        await sql.end();
      });
      const [row] = await sql<{ ok: number }[]>`SELECT 1 AS ok`;
      expect(row?.ok).toBe(1);
    }
  });
});
