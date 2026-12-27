import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, expectTypeOf, it } from "vitest";
import { tripBookings, tripCostByCategory, tripItinerary, tripsForUser } from "../src/index.ts";
import { connect } from "./helpers.ts";
import { inRollback } from "./schema-fixtures.ts";

const owner = connect("ownerUrl");

type Query = { toSQL(): { sql: string; params: unknown[] } };

async function run<T>(tx: { unsafe: (q: string, p: never[]) => PromiseLike<T[]> }, query: Query) {
  const { sql, params } = query.toSQL();
  return await tx.unsafe(sql, params as never[]);
}

describe("trip queries", () => {
  it("exports typed itinerary and cost by category queries", () => {
    expect(typeof tripItinerary).toBe("function");
    expect(typeof tripCostByCategory).toBe("function");
    const itinerary = tripItinerary("00000000-0000-7000-a000-000000000001");
    const costs = tripCostByCategory("00000000-0000-7000-a000-000000000001");
    // Result rows are typed from the schema, not any.
    type ItineraryRow = ReturnType<typeof tripItinerary>["_"]["result"][number];
    type CostRow = ReturnType<typeof tripCostByCategory>["_"]["result"][number];
    expectTypeOf<ItineraryRow["sortKey"]>().toEqualTypeOf<string>();
    expectTypeOf<ItineraryRow["date"]>().toEqualTypeOf<string | null>();
    expectTypeOf<CostRow["currency"]>().toEqualTypeOf<string>();
    expectTypeOf<CostRow["totalMinor"]>().toEqualTypeOf<string>();

    const q5 = itinerary.toSQL();
    expect(q5.sql).toMatch(/from "app"\."stop"/);
    expect(q5.sql).toMatch(/"deleted_at" is null/);
    expect(q5.sql).toMatch(/order by "app"\."stop"\."date" asc, "app"\."stop"\."sort_key" asc/);
    const q6 = costs.toSQL();
    expect(q6.sql).toMatch(/from "app"\."cost_item"/);
    expect(q6.sql).toMatch(
      /group by "app"\."cost_item"\."category", "app"\."cost_item"\."currency"/,
    );
    expect(q6.sql).toMatch(/"deleted_at" is null/);
  });

  it("itinerary and cost queries filter by trip, skip deleted rows and keep currencies apart", async () => {
    await inRollback(owner, async (tx) => {
      const [user] = await tx<{ id: string }[]>`
        INSERT INTO app.app_user (email) VALUES ('trip-queries@example.test') RETURNING id`;
      const userId = user?.id ?? "";
      const [a] = await tx<{ id: string }[]>`
        INSERT INTO app.trip (owner_id, title) VALUES (${userId}, 'A') RETURNING id`;
      const [b] = await tx<{ id: string }[]>`
        INSERT INTO app.trip (owner_id, title) VALUES (${userId}, 'B') RETURNING id`;
      const tripA = a?.id ?? "";
      const tripB = b?.id ?? "";

      const addStop = (trip: string, date: string | null, key: string, title: string) =>
        tx`INSERT INTO app.stop (trip_id, date, sort_key, title, kind, tz, created_by)
           VALUES (${trip}, ${date}, ${key}, ${title}, 'sight', 'Asia/Tokyo', ${userId})`;
      // Inserted out of order on purpose.
      await addStop(tripA, "2027-02-18", "a0", "day 2");
      await addStop(tripA, "2027-02-17", "b0", "day 1 second");
      await addStop(tripA, "2027-02-17", "a0", "day 1 first");
      await addStop(tripA, null, "a0", "unscheduled");
      await addStop(tripB, "2027-02-17", "a0", "other trip");
      await tx`INSERT INTO app.stop (trip_id, date, sort_key, title, kind, tz, created_by, deleted_at)
               VALUES (${tripA}, '2027-02-17', 'a5', 'deleted', 'sight', 'Asia/Tokyo', ${userId}, now())`;

      const stops = await run(tx, tripItinerary(tripA));
      expect((stops as { title: string }[]).map((s) => s.title)).toEqual([
        "day 1 first",
        "day 1 second",
        "day 2",
        "unscheduled",
      ]);

      const addCost = (
        trip: string,
        category: string,
        currency: string,
        amount: number,
        key: string,
        deleted = false,
      ) =>
        tx.unsafe(
          `INSERT INTO app.cost_item (trip_id, category, phase, status, amount_minor, currency, source, source_id, deleted_at)
           VALUES ($1, $2, 'in_trip', 'paid', $3, $4, 'manual', $5, ${deleted ? "now()" : "NULL"})`,
          [trip, category, amount, currency, key],
        );
      await addCost(tripA, "food", "PHP", 1000, "a1");
      await addCost(tripA, "food", "PHP", 2500, "a2");
      await addCost(tripA, "food", "JPY", 700, "a3");
      await addCost(tripA, "transport", "PHP", 400, "a4");
      await addCost(tripA, "food", "PHP", 99999, "a5", true);
      await addCost(tripB, "food", "PHP", 123456, "b1");
      await addCost(tripB, "shopping", "USD", 5, "b2");

      const totals = await run(tx, tripCostByCategory(tripA));
      expect(totals).toEqual([
        { category: "food", currency: "JPY", total_minor: "700" },
        { category: "food", currency: "PHP", total_minor: "3500" },
        { category: "transport", currency: "PHP", total_minor: "400" },
      ]);

      const other = await run(tx, tripCostByCategory(tripB));
      expect(other).toEqual([
        { category: "food", currency: "PHP", total_minor: "123456" },
        { category: "shopping", currency: "USD", total_minor: "5" },
      ]);
      const otherStops = await run(tx, tripItinerary(tripB));
      expect((otherStops as { title: string }[]).map((s) => s.title)).toEqual(["other trip"]);
    });
  });

  it("itinerary rows carry the place snapshot, cost input and the saved place's details", async () => {
    const q5 = tripItinerary("00000000-0000-7000-a000-000000000001").toSQL();
    expect(q5.sql).toMatch(
      /left join "app"\."place" on "app"\."place"\."id" = "app"\."stop"\."place_id"/,
    );
    await inRollback(owner, async (tx) => {
      const [user] = await tx<{ id: string }[]>`
        INSERT INTO app.app_user (email) VALUES ('trip-queries-place@example.test') RETURNING id`;
      const userId = user?.id ?? "";
      const [t] = await tx<{ id: string }[]>`
        INSERT INTO app.trip (owner_id, title) VALUES (${userId}, 'P') RETURNING id`;
      const [p] = await tx<{ id: string }[]>`
        INSERT INTO app.place (name, kind, details) VALUES ('Senso-ji', 'sight', '{"v":1,"openingHours":"Mo-Su 06:00-17:00"}'::jsonb)
        RETURNING id`;
      await tx`INSERT INTO app.stop (trip_id, date, sort_key, title, kind, tz, created_by, place_id, place_snapshot, cost_input)
               VALUES (${t?.id ?? ""}, '2027-02-17', 'i', 'Temple', 'sight', 'Asia/Tokyo', ${userId}, ${p?.id ?? ""},
                       '{"v":1,"name":"Senso-ji","kind":"sight","lat":35.7,"lng":139.8}'::jsonb,
                       '{"v":1,"amountMinor":500,"currency":"JPY","basis":"per_person"}'::jsonb)`;
      await tx`INSERT INTO app.stop (trip_id, date, sort_key, title, kind, tz, created_by)
               VALUES (${t?.id ?? ""}, '2027-02-17', 'r', 'Walk', 'other', 'Asia/Tokyo', ${userId})`;
      const rows = (await run(tx, tripItinerary(t?.id ?? ""))) as Record<string, unknown>[];
      expect(rows.map((r) => [r.title, r.place_snapshot, r.cost_input, r.details])).toEqual([
        [
          "Temple",
          { v: 1, name: "Senso-ji", kind: "sight", lat: 35.7, lng: 139.8 },
          { v: 1, amountMinor: 500, currency: "JPY", basis: "per_person" },
          { v: 1, openingHours: "Mo-Su 06:00-17:00" },
        ],
        ["Walk", null, null, null],
      ]);
    });
  });

  it("tripsForUser lists one user's live trips newest first by id, with the role, a page at a time", async () => {
    const q = tripsForUser("00000000-0000-7000-9000-000000000001", null, 2).toSQL();
    // Each member row looks its live trip up by primary key; `limit 1` keeps the lookup lateral.
    expect(q.sql).toMatch(
      /from "app"\."trip_member" inner join lateral \(select .* from "app"\."trip" where \("app"\."trip"\."id" = "app"\."trip_member"\."trip_id" and "app"\."trip"\."deleted_at" is null\) limit \$\d\) "live_trip" on true/,
    );
    expect(q.sql).toMatch(/order by "app"\."trip_member"\."trip_id" desc limit \$\d/);
    type Row = ReturnType<typeof tripsForUser>["_"]["result"][number];
    expectTypeOf<Row["role"]>().toEqualTypeOf<"admin" | "co_admin" | "traveler" | "viewer">();
    await inRollback(owner, async (tx) => {
      const [a] = await tx<{ id: string }[]>`
        INSERT INTO app.app_user (email) VALUES ('trip-list-a@example.test') RETURNING id`;
      const [b] = await tx<{ id: string }[]>`
        INSERT INTO app.app_user (email) VALUES ('trip-list-b@example.test') RETURNING id`;
      const userA = a?.id ?? "";
      const userB = b?.id ?? "";
      const ids: string[] = [];
      for (let i = 1; i <= 5; i++) {
        const id = `01900000-0000-7000-8000-00000000000${i}`;
        ids.push(id);
        await tx`INSERT INTO app.trip (id, owner_id, title) VALUES (${id}, ${userA}, ${`T${i}`})`;
        await tx`INSERT INTO app.trip_member (trip_id, user_id, role, display_name)
                 VALUES (${id}, ${userA}, ${i === 2 ? "viewer" : "admin"}, 'A')`;
      }
      await tx`UPDATE app.trip SET deleted_at = now() WHERE id = ${ids[3] ?? ""}`;
      await tx`INSERT INTO app.trip_member (trip_id, user_id, role, display_name)
               VALUES (${ids[0] ?? ""}, ${userB}, 'traveler', 'B')`;

      const page1 = (await run(tx, tripsForUser(userA, null, 2))) as Record<string, unknown>[];
      expect(page1.map((r) => r.title)).toEqual(["T5", "T3", "T2"]);
      const page2 = (await run(tx, tripsForUser(userA, ids[2] ?? "", 2))) as Record<
        string,
        unknown
      >[];
      expect(page2.map((r) => [r.title, r.role])).toEqual([
        ["T2", "viewer"],
        ["T1", "admin"],
      ]);
      const other = (await run(tx, tripsForUser(userB, null, 50))) as Record<string, unknown>[];
      expect(other.map((r) => [r.title, r.role])).toEqual([["T1", "traveler"]]);
    });
  });

  it("tripBookings gives a member the live trip's bookings with the live stops of that trip", async () => {
    await inRollback(owner, async (tx) => {
      const insert = async (query: string, params: unknown[]) => {
        const [row] = await tx.unsafe<{ id: string }[]>(query, params as never[]);
        return row?.id ?? "";
      };
      const user = (email: string) =>
        insert("INSERT INTO app.app_user (email) VALUES ($1) RETURNING id", [email]);
      const member = await user("trip-bookings-a@example.test");
      const stranger = await user("trip-bookings-b@example.test");
      const trip = async (title: string) => {
        const id = await insert(
          "INSERT INTO app.trip (owner_id, title) VALUES ($1, $2) RETURNING id",
          [member, title],
        );
        await tx`INSERT INTO app.trip_member (trip_id, user_id, role, display_name)
                 VALUES (${id}, ${member}, 'viewer', 'A')`;
        return id;
      };
      const a = await trip("A");
      const b = await trip("B");
      const empty = await trip("Empty");
      const booking = (tripId: string, status: string, deleted = false) =>
        insert(
          `INSERT INTO app.booking (trip_id, type, status, confirmation_code, details, source, created_by, deleted_at)
           VALUES ($1, 'restaurant', $2, 'AB12', '{"title":"Dinner"}', 'manual', $3, ${deleted ? "now()" : "NULL"})
           RETURNING id`,
          [tripId, status, member],
        );
      const stop = (tripId: string, bookingId: string, deleted = false) =>
        insert(
          `INSERT INTO app.stop (trip_id, sort_key, title, kind, tz, created_by, booking_id, deleted_at)
           VALUES ($1, 'a0', 'S', 'food', 'Asia/Tokyo', $2, $3, ${deleted ? "now()" : "NULL"}) RETURNING id`,
          [tripId, member, bookingId],
        );
      const linked = await booking(a, "confirmed");
      const cancelled = await booking(a, "cancelled");
      await booking(a, "confirmed", true);
      await booking(b, "confirmed");
      const own = await stop(a, linked);
      await stop(a, linked, true);
      await stop(b, linked);
      const file = (tripId: string, bookingId: string, title: string, second: number) =>
        insert(
          `INSERT INTO app.document (trip_id, booking_id, kind, title, r2_key, mime, size_bytes,
                                     sha256, source, created_at)
           VALUES ($1::uuid, $2, 'other', $3, 'booking-files/' || $1::uuid || '/' || uuidv7(), 'image/png',
                   7, 'x', 'upload', '2027-01-01T00:00:00Z'::timestamptz + make_interval(secs => $4))
           RETURNING id`,
          [tripId, bookingId, title, second],
        );
      const newer = await file(a, linked, "newer.png", 2);
      const older = await file(a, linked, "older.png", 1);
      await file(b, linked, "another-trip.png", 0);

      type Row = {
        tripId: string;
        role: string;
        bookings: { id: string; stopIds: string[]; files: unknown[] }[];
      };
      const dialect = new PgDialect();
      const read = async (tripId: string, userId: string) => {
        const query = dialect.sqlToQuery(tripBookings(tripId, userId));
        return (await tx.unsafe(query.sql, query.params as never[])) as unknown as Row[];
      };
      const [row] = await read(a, member);
      expect(row).toMatchObject({ tripId: a, role: "viewer" });
      expect(new Map(row?.bookings.map((x) => [x.id, x.stopIds]))).toEqual(
        new Map([
          [linked, [own]],
          [cancelled, []],
        ]),
      );
      expect(row?.bookings.find((x) => x.id === cancelled)?.files).toEqual([]);
      const type = { contentType: "image/png", sizeBytes: 7 };
      expect(row?.bookings.find((x) => x.id === linked)).toMatchObject({
        files: [
          { id: older, name: "older.png", ...type, addedAt: "2027-01-01T00:00:01+00:00" },
          { id: newer, name: "newer.png", ...type, addedAt: "2027-01-01T00:00:02+00:00" },
        ],
        type: "restaurant",
        status: "confirmed",
        provider: null,
        confirmationCode: "AB12",
        details: { title: "Dinner" },
        detailsVersion: 1,
      });
      expect(await read(empty, member)).toEqual([{ tripId: empty, role: "viewer", bookings: [] }]);
      expect(await read(a, stranger)).toEqual([]);
      await tx`UPDATE app.trip SET deleted_at = now() WHERE id = ${a}`;
      expect(await read(a, member)).toEqual([]);
    });
  });
});
