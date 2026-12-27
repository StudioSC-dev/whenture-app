import { describe, expect, it } from "vitest";
import { connect } from "./helpers.ts";

const api = connect("apiUrl");
const owner = connect("ownerUrl");

/** A table's columns in order, as the migrated database has them. */
async function columnsOf(table: string): Promise<string[]> {
  const rows = await owner<{ column_name: string }[]>`
    SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'app' AND table_name = ${table}
     ORDER BY ordinal_position`;
  return rows.map((row) => row.column_name);
}

describe("flight lookups are kept in two server-only tables", () => {
  it("flight_lookup and flight_source_call hold exactly the columns of rule 9", async () => {
    expect(await columnsOf("flight_lookup")).toEqual([
      "id",
      "user_id",
      "flight_number",
      "flight_date",
      "status",
      "legs",
      "legs_version",
      "attribution",
      "attribution_url",
      "busy_today",
      "error",
      "calls",
      "created_at",
      "started_at",
      "finished_at",
    ]);
    expect(await columnsOf("flight_source_call")).toEqual(["id", "called_at"]);
  });

  it("the API's role can read and write both, as it can the place lookups", async () => {
    await api.begin(async (tx) => {
      const [user] = await tx<{ id: string }[]>`
        INSERT INTO app.app_user (email) VALUES ('flight-lookup-dml@example.test') RETURNING id`;
      const userId = user?.id ?? "";
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO app.flight_lookup (user_id, flight_number, flight_date)
        VALUES (${userId}, 'ZZ428', '2027-02-17') RETURNING id`;
      const id = row?.id ?? "";
      expect(await tx`SELECT status, calls FROM app.flight_lookup WHERE id = ${id}`).toEqual([
        { status: "queued", calls: 0 },
      ]);
      await tx`UPDATE app.flight_lookup SET status = 'done', legs = '[]'::jsonb, busy_today = false
                WHERE id = ${id}`;
      expect(await tx`DELETE FROM app.flight_lookup WHERE id = ${id} RETURNING id`).toHaveLength(1);

      const [call] = await tx<{ id: string }[]>`
        INSERT INTO app.flight_source_call DEFAULT VALUES RETURNING id`;
      const callId = call?.id ?? "";
      expect(
        await tx`SELECT count(*)::int AS n FROM app.flight_source_call WHERE id = ${callId}`,
      ).toEqual([{ n: 1 }]);
      await tx`UPDATE app.flight_source_call SET called_at = now() - interval '8 days' WHERE id = ${callId}`;
      expect(
        await tx`DELETE FROM app.flight_source_call WHERE id = ${callId} RETURNING id`,
      ).toHaveLength(1);

      // The place lookups, by the same login, for comparison.
      const [place] = await tx<{ id: string }[]>`
        INSERT INTO app.place_lookup (kind, user_id, query)
        VALUES ('search', ${userId}, 'senso-ji') RETURNING id`;
      expect(
        await tx`DELETE FROM app.place_lookup WHERE id = ${place?.id ?? ""} RETURNING id`,
      ).toHaveLength(1);
      // Leave nothing behind in a shared database.
      await tx`DELETE FROM app.app_user WHERE id = ${userId}`;
    });
    const [left] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM app.app_user WHERE email = 'flight-lookup-dml@example.test'`;
    expect(left?.n).toBe(0);
  });
});
