import { readFile } from "node:fs/promises";
import { describe, expect, inject, it } from "vitest";
import {
  appSchemaClasses,
  type RuleName,
  type TableClass,
  type TableRules,
} from "../src/schema-classes.ts";
import { type Catalog, describeSchema, dumpRows, readCatalog } from "./catalog.ts";
import { connect } from "./helpers.ts";
import {
  createScratchDatabase,
  journalEntries,
  migrationsPrefix,
  throughSchemaRules,
} from "./legacy-db.ts";
import { failureCode, inRollback, seedApp } from "./schema-fixtures.ts";

const owner = connect("ownerUrl");
const appClasses: Record<string, TableRules> = appSchemaClasses;
const classes = appClasses;
const repoRoot = new URL("../../../", import.meta.url);
const packageRoot = new URL("../", import.meta.url);

/* ------------------------------------------------------------------ */
/* The rules, checked against a catalog                                */
/* ------------------------------------------------------------------ */

type Violation = `${string}.${string}:${RuleName}`;

/** Every rule the classification promises, checked against the catalog. Returns the broken ones. */
function findViolations(
  catalog: Catalog,
  honorExceptions: boolean,
  classes: Record<string, TableRules> = appClasses,
): string[] {
  const out = new Set<Violation>();
  const col = (table: string, column: string) =>
    catalog.columns.find((c) => c.table === table && c.column === column);

  for (const table of catalog.tables) {
    const rules = classes[table];
    if (!rules) continue;
    const tripId = col(table, "trip_id");
    if (rules.class === "trip") {
      if (!tripId?.notNull) out.add(`${table}.trip_id:trip_id_not_null`);
      const indexed = catalog.indexes.some((i) => i.table === table && i.firstColumn === "trip_id");
      if (!indexed) out.add(`${table}.trip_id:trip_id_index`);
    }
    if (rules.class === "personal" && !col(table, "user_id")?.notNull) {
      out.add(`${table}.user_id:user_id_not_null`);
    }
    if (rules.class === "mixed") {
      // trip_id exists and is nullable (the row may belong to a user only)
      if (!tripId || tripId.notNull) out.add(`${table}.trip_id:trip_id_not_null`);
      // the user column exists and its nullability is exactly what the classification says
      const user = rules.userColumn ? col(table, rules.userColumn.name) : undefined;
      if (!user || !rules.userColumn || user.notNull !== rules.userColumn.notNull) {
        out.add(`${table}.${rules.userColumn?.name ?? "user_id"}:user_id_not_null`);
      }
    }
    if (catalog.idPrimaryKeys.includes(table) && col(table, "id")?.default !== "uuidv7()") {
      out.add(`${table}.id:uuid_v7_id`);
    }

    const deletedAt = col(table, "deleted_at");
    const softDeleteOk = rules.removable
      ? deletedAt !== undefined &&
        !deletedAt.notNull &&
        deletedAt.dataType === "timestamp with time zone"
      : deletedAt === undefined;
    if (!softDeleteOk) out.add(`${table}.deleted_at:soft_delete`);

    const jsonbColumns = catalog.columns.filter((c) => c.table === table && c.dataType === "jsonb");
    for (const c of jsonbColumns) {
      const entry = rules.jsonb?.[c.column];
      if (!entry) out.add(`${table}.${c.column}:jsonb_version`);
      else if ("versionColumn" in entry && !col(table, entry.versionColumn)) {
        out.add(`${table}.${c.column}:jsonb_version`);
      } else if ("noVersionReason" in entry && entry.noVersionReason.trim() === "") {
        out.add(`${table}.${c.column}:jsonb_version`);
      }
    }
    for (const name of Object.keys(rules.jsonb ?? {})) {
      if (col(table, name)?.dataType !== "jsonb") out.add(`${table}.${name}:jsonb_version`);
    }

    const moneyColumns = catalog.columns.filter(
      (c) => c.table === table && c.column.endsWith("_minor"),
    );
    for (const c of moneyColumns) {
      const entry = rules.money?.[c.column];
      let ok = false;
      if (entry && "currencyColumn" in entry) ok = col(table, entry.currencyColumn) !== undefined;
      else if (entry && "inherits" in entry) {
        const { viaColumn, table: source, currencyColumn } = entry.inherits;
        ok =
          catalog.foreignKeys.some(
            (f) => f.table === table && f.column === viaColumn && f.refTable === source,
          ) && col(source, currencyColumn) !== undefined;
      } else if (entry) ok = /^[A-Z]{3}$/.test(entry.fixedCurrency) && entry.reason.trim() !== "";
      if (!ok) out.add(`${table}.${c.column}:money_currency`);
    }
    for (const name of Object.keys(rules.money ?? {})) {
      if (!moneyColumns.some((c) => c.column === name)) out.add(`${table}.${name}:money_currency`);
    }
  }

  const all = [...out].sort();
  if (!honorExceptions) return all;
  const excepted = new Set(
    Object.entries(classes).flatMap(([table, r]) =>
      (r.exceptions ?? []).map((e) => `${table}.${e.column}:${e.rule}`),
    ),
  );
  return all.filter((v) => !excepted.has(v));
}

/* ------------------------------------------------------------------ */
/* AC1, AC2, AC3                                                       */
/* ------------------------------------------------------------------ */

describe("app schema classification", () => {
  it("records the class, removability, JSONB and money rules for each app table", () => {
    const valid: TableClass[] = ["root", "trip", "personal", "mixed", "server_only"];
    const entries = Object.entries(classes);
    expect(entries.length).toBeGreaterThan(0);
    for (const [table, rules] of entries) {
      expect(valid, table).toContain(rules.class);
      expect(typeof rules.removable, table).toBe("boolean");
      if (!rules.removable && rules.class !== "server_only") {
        expect(rules.note?.trim(), `${table} says why it is not removable`).toBeTruthy();
      }
      if (rules.class === "mixed") expect(rules.userColumn, table).toBeDefined();
      for (const [column, rule] of Object.entries(rules.jsonb ?? {})) {
        const ok =
          ("versionColumn" in rule && rule.versionColumn !== "") ||
          ("noVersionReason" in rule && rule.noVersionReason.trim() !== "");
        expect(ok, `${table}.${column} has a version column or a reason`).toBe(true);
      }
      for (const [column, rule] of Object.entries(rules.money ?? {})) {
        expect(column.endsWith("_minor"), `${table}.${column}`).toBe(true);
        const ok =
          "currencyColumn" in rule ||
          "inherits" in rule ||
          ("fixedCurrency" in rule && rule.reason.trim() !== "");
        expect(ok, `${table}.${column} names its currency`).toBe(true);
      }
      for (const e of rules.exceptions ?? []) {
        expect(e.reason.trim(), `${table} ${e.rule} exception has a reason`).not.toBe("");
      }
    }
    expect(
      entries
        .filter(([, r]) => r.class === "root")
        .map(([t]) => t)
        .sort(),
    ).toEqual(["app_user", "trip"]);
    expect(
      entries
        .filter(([, r]) => r.class === "mixed")
        .map(([t]) => t)
        .sort(),
    ).toEqual(["document", "notification"]);
  });

  it("matches the app table classification to the migrated catalog in both directions", async () => {
    const catalog = await readCatalog(owner, "app");
    const classified = Object.keys(classes).sort();
    const missingFromClassification = catalog.tables.filter((t) => !classified.includes(t));
    const missingFromCatalog = classified.filter((t) => !catalog.tables.includes(t));
    expect(missingFromClassification).toEqual([]);
    expect(missingFromCatalog).toEqual([]);
  });

  it("enforces the classified app schema rules and checklist uniqueness", async () => {
    const catalog = await readCatalog(owner, "app");
    expect(findViolations(catalog, true)).toEqual([]);

    await inRollback(owner, async (tx) => {
      const ids = await seedApp(tx);
      await tx`INSERT INTO app.checklist_item (trip_id, rule_key, title, sort_key)
               VALUES (${ids.tripA}, 'visa:JP', 'Visa', 'a')`;
      expect(
        await failureCode(
          tx,
          (sp) => sp`INSERT INTO app.checklist_item (trip_id, rule_key, title, sort_key)
                     VALUES (${ids.tripA}, 'visa:JP', 'Visa again', 'b')`,
        ),
      ).toBe("23505");
      // another trip may use the same rule, and items added by hand (no rule) never collide
      expect(
        await failureCode(
          tx,
          (sp) => sp`INSERT INTO app.checklist_item (trip_id, rule_key, title, sort_key)
                     VALUES (${ids.tripB}, 'visa:JP', 'Visa', 'a')`,
        ),
      ).toBeNull();
      for (const sortKey of ["c", "d"]) {
        expect(
          await failureCode(
            tx,
            (sp) => sp`INSERT INTO app.checklist_item (trip_id, title, sort_key)
                       VALUES (${ids.tripA}, 'By hand', ${sortKey})`,
          ),
        ).toBeNull();
      }
    });
  });

  it("catches a rule that stops holding", async () => {
    const catalog = await readCatalog(owner, "app");
    const broken: Catalog = {
      ...catalog,
      indexes: catalog.indexes.filter((i) => !(i.table === "stop" && i.firstColumn === "trip_id")),
      columns: catalog.columns.filter(
        (c) => !(c.table === "stop" && c.column === "cost_input_version"),
      ),
    };
    expect(findViolations(broken, true)).toEqual([
      "stop.cost_input:jsonb_version",
      "stop.trip_id:trip_id_index",
    ]);
  });

  it("catches a mixed table whose trip_id or user column has the wrong nullability", async () => {
    const catalog = await readCatalog(owner, "app");
    const nullability = (table: string, column: string) =>
      catalog.columns.find((c) => c.table === table && c.column === column)?.notNull;
    // the migrated catalog matches the classification
    expect(nullability("document", "trip_id")).toBe(false);
    expect(nullability("document", "owner_user_id")).toBe(false);
    expect(nullability("notification", "trip_id")).toBe(false);
    expect(nullability("notification", "user_id")).toBe(true);

    const flip = (table: string, column: string, notNull: boolean): Catalog => ({
      ...catalog,
      columns: catalog.columns.map((c) =>
        c.table === table && c.column === column ? { ...c, notNull } : c,
      ),
    });
    expect(findViolations(flip("notification", "trip_id", true), true)).toEqual([
      "notification.trip_id:trip_id_not_null",
    ]);
    expect(findViolations(flip("document", "trip_id", true), true)).toEqual([
      "document.trip_id:trip_id_not_null",
    ]);
    expect(findViolations(flip("document", "owner_user_id", true), true)).toEqual([
      "document.owner_user_id:user_id_not_null",
    ]);
    expect(findViolations(flip("notification", "user_id", false), true)).toEqual([
      "notification.user_id:user_id_not_null",
    ]);
  });
});

/* ------------------------------------------------------------------ */
/* AC4                                                                 */
/* ------------------------------------------------------------------ */

type ChildCase = {
  child: string;
  parent: string;
  parentColumn: string;
  extraColumn: string;
  extraValue: string;
  parentOf: (ids: Awaited<ReturnType<typeof seedApp>>) => string;
};

const childCases: ChildCase[] = [
  {
    child: "booking_traveler",
    parent: "booking",
    parentColumn: "booking_id",
    extraColumn: "",
    extraValue: "",
    parentOf: (ids) => ids.bookingA,
  },
  {
    child: "cost_share",
    parent: "cost_item",
    parentColumn: "cost_item_id",
    extraColumn: ", share_minor",
    extraValue: ", 500",
    parentOf: (ids) => ids.costItemA,
  },
  {
    child: "stop_attendance",
    parent: "stop",
    parentColumn: "stop_id",
    extraColumn: "",
    extraValue: "",
    parentOf: (ids) => ids.stopA,
  },
];

describe("child rows agree with their parent's trip", () => {
  it("rejects cross-trip inserts and updates for booking travelers, cost shares and stop attendance", async () => {
    for (const c of childCases) {
      await inRollback(owner, async (tx) => {
        const ids = await seedApp(tx);
        const parentId = c.parentOf(ids);
        const insert = (trip: string) => (sp: typeof tx) =>
          sp.unsafe(
            `INSERT INTO app.${c.child} (${c.parentColumn}, user_id, trip_id${c.extraColumn})
             VALUES ($1, $2, $3${c.extraValue})`,
            [parentId, ids.userA, trip],
          );

        expect(await failureCode(tx, insert(ids.tripB)), `${c.child} cross-trip insert`).toBe(
          "23503",
        );
        expect(await failureCode(tx, insert(ids.tripA)), `${c.child} same-trip insert`).toBeNull();

        const moveChild = await failureCode(tx, (sp) =>
          sp.unsafe(`UPDATE app.${c.child} SET trip_id = $1 WHERE ${c.parentColumn} = $2`, [
            ids.tripB,
            parentId,
          ]),
        );
        expect(moveChild, `${c.child} cross-trip update`).toBe("23503");

        // Moving the parent to another trip while it has a child: the database rejects it and both
        // rows stay on trip A, or (if it ever allows it) both rows end up on trip B.
        const moveParent = await failureCode(tx, (sp) =>
          sp.unsafe(`UPDATE app.${c.parent} SET trip_id = $1 WHERE id = $2`, [ids.tripB, parentId]),
        );
        const pairs = await tx.unsafe(
          `SELECT p.trip_id AS parent_trip, c.trip_id AS child_trip
             FROM app.${c.parent} p JOIN app.${c.child} c ON c.${c.parentColumn} = p.id WHERE p.id = $1`,
          [parentId],
        );
        expect(pairs, `${c.child} still exists after the parent move attempt`).toHaveLength(1);
        const expectedTrip = moveParent === null ? ids.tripB : ids.tripA;
        if (moveParent !== null) expect(moveParent, `${c.parent} move rejected`).toBe("23503");
        expect(pairs[0]?.parent_trip, `${c.parent} trip`).toBe(expectedTrip);
        expect(pairs[0]?.child_trip, `${c.child} trip`).toBe(expectedTrip);
      });
    }
  });
});

/* ------------------------------------------------------------------ */
/* AC5, AC6, AC9: the upgrade from 0000                                */
/* ------------------------------------------------------------------ */

const documentInsert = (kind: string, sensitivity: string, key: string) =>
  `INSERT INTO app.document (kind, title, r2_key, mime, size_bytes, sha256, sensitivity, source)
   VALUES ('${kind}', '${kind}', '${key}', 'application/pdf', 10, 'abc', '${sensitivity}', 'upload')`;

describe("the upgrade from the first migration", () => {
  it("upgrades existing passport and visa sensitivity and enforces it on new rows", async () => {
    const through = await throughSchemaRules();
    const db = await createScratchDatabase(inject("db").ownerUrl);
    try {
      await db.migrateWith(await migrationsPrefix(1));
      await db.sql.unsafe(documentInsert("passport", "normal", "k1"));
      await db.sql.unsafe(documentInsert("visa", "normal", "k2"));
      await db.sql.unsafe(documentInsert("ticket", "normal", "k3"));
      await db.migrateWith(through.folder);

      const rows = await db.sql<{ kind: string; sensitivity: string }[]>`
        SELECT kind, sensitivity FROM app.document ORDER BY kind::text`;
      expect(rows).toEqual([
        { kind: "passport", sensitivity: "sensitive" },
        { kind: "ticket", sensitivity: "normal" },
        { kind: "visa", sensitivity: "sensitive" },
      ]);

      await inRollback(db.sql, async (tx) => {
        for (const kind of ["passport", "visa"]) {
          expect(
            await failureCode(tx, (sp) => sp.unsafe(documentInsert(kind, "normal", `n-${kind}`))),
          ).toBe("23514");
          expect(
            await failureCode(tx, (sp) =>
              sp.unsafe(documentInsert(kind, "sensitive", `s-${kind}`)),
            ),
          ).toBeNull();
          // an update back to normal is rejected too
          expect(
            await failureCode(tx, (sp) =>
              sp.unsafe(
                `UPDATE app.document SET sensitivity = 'normal' WHERE r2_key = 's-${kind}'`,
              ),
            ),
          ).toBe("23514");
        }
      });
    } finally {
      await db.drop();
    }
  });

  it("applies exactly one new migration and honors documented rule exceptions", async () => {
    const entries = await journalEntries();
    expect(entries.filter((e) => e.tag.startsWith("0001_"))).toHaveLength(1);

    // Every recorded exception is used (none is stale), nothing else is violated, and with the
    // exceptions applied no violation is left.
    const catalog = await readCatalog(owner, "app");
    const recorded = Object.entries(classes)
      .flatMap(([table, r]) => (r.exceptions ?? []).map((e) => `${table}.${e.column}:${e.rule}`))
      .sort();
    expect(recorded.length).toBeGreaterThan(0);
    expect(findViolations(catalog, false)).toEqual(recorded);
    expect(findViolations(catalog, true)).toEqual([]);

    // An exception exempts only the column and rule it names.
    const broken: Catalog = {
      ...catalog,
      columns: catalog.columns.filter(
        (c) =>
          !(c.table === "trip_city" && c.column === "deleted_at") &&
          !(c.table === "stop" && c.column === "cost_input_version"),
      ),
    };
    const withException: Record<string, TableRules> = {
      ...classes,
      trip_city: {
        ...(classes.trip_city as TableRules),
        exceptions: [
          { rule: "soft_delete", column: "deleted_at", reason: "test: product decision pending" },
        ],
      },
    };
    expect(findViolations(broken, false, withException)).toEqual([
      "booking_traveler.deleted_at:soft_delete",
      "stop.cost_input:jsonb_version",
      "trip_city.deleted_at:soft_delete",
      "trip_member.deleted_at:soft_delete",
    ]);
    expect(findViolations(broken, true, withException)).toEqual(["stop.cost_input:jsonb_version"]);

    // 0001 is one new migration on top of 0000, and fails atomically on a cross-trip child.
    const through = await throughSchemaRules();
    const db = await createScratchDatabase(inject("db").ownerUrl);
    try {
      await db.migrateWith(await migrationsPrefix(1));
      const [before] = await db.sql<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
      expect(before?.n).toBe(1);

      const ids = await db.sql.begin((tx) => seedApp(tx));
      await db.sql.unsafe(documentInsert("passport", "normal", "k1"));
      await db.sql`INSERT INTO app.booking_traveler (booking_id, user_id, trip_id)
                   VALUES (${ids.bookingA}, ${ids.userA}, ${ids.tripB})`;
      const dataBefore = await dumpRows(db.sql, "app", ["booking_traveler", "document", "stop"]);

      await expect(db.migrateWith(through.folder)).rejects.toMatchObject({
        cause: { code: "23503" },
      });

      const [after] = await db.sql<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
      expect(after?.n).toBe(1);
      expect(await dumpRows(db.sql, "app", ["booking_traveler", "document", "stop"])).toEqual(
        dataBefore,
      );
      const columns = await db.sql`
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'app' AND table_name = 'stop' AND column_name = 'cost_input_version'`;
      expect(columns).toHaveLength(0);

      // With the cross-trip row repaired by hand, the same migration applies.
      await db.sql`UPDATE app.booking_traveler SET trip_id = ${ids.tripA}`;
      await db.migrateWith(through.folder);
      const [applied] = await db.sql<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
      expect(applied?.n).toBe(through.count);
    } finally {
      await db.drop();
    }
  });

  it("preserves prices schema and data and unrelated app schema and data across the migration", async () => {
    const through = await throughSchemaRules();
    const db = await createScratchDatabase(inject("db").ownerUrl);
    try {
      await db.migrateWith(await migrationsPrefix(1));
      const ids = await db.sql.begin((tx) => seedApp(tx));
      await db.sql`INSERT INTO app.user_settings (user_id, inbound_alias) VALUES (${ids.userA}, 'alias-a')`;
      await db.sql`INSERT INTO app.trip_member (trip_id, user_id, role, display_name)
                   VALUES (${ids.tripA}, ${ids.userA}, 'admin', 'A')`;
      await db.sql`INSERT INTO app.preference (user_id, key, value, source)
                   VALUES (${ids.userA}, 'food.avoid', '{"x":1}', 'stated')`;
      await db.sql`INSERT INTO app.flight_segment (trip_id, booking_id, carrier, flight_number, dep_airport,
                     arr_airport, scheduled_dep, scheduled_arr, dep_tz, arr_tz, live_status)
                   VALUES (${ids.tripA}, ${ids.bookingA}, 'PR', '412', 'MNL', 'HND', now(), now(), 'Asia/Manila',
                     'Asia/Tokyo', '{"s":"on_time"}')`;
      await db.sql`INSERT INTO app.notification (user_id, kind, payload) VALUES (${ids.userA}, 'k', '{"a":1}')`;
      await db.sql`INSERT INTO app.booking_traveler (booking_id, user_id, trip_id)
                   VALUES (${ids.bookingA}, ${ids.userA}, ${ids.tripA})`;
      await db.sql`INSERT INTO app.cost_share (cost_item_id, user_id, trip_id, share_minor)
                   VALUES (${ids.costItemA}, ${ids.userA}, ${ids.tripA}, 400)`;
      await db.sql`INSERT INTO app.stop_attendance (stop_id, user_id, trip_id)
                   VALUES (${ids.stopA}, ${ids.userA}, ${ids.tripA})`;
      await db.sql`INSERT INTO app.checklist_item (trip_id, rule_key, title, sort_key)
                   VALUES (${ids.tripA}, 'visa:JP', 'Visa', 'a')`;
      await db.sql.unsafe(documentInsert("passport", "normal", "k1"));
      await db.sql.unsafe(documentInsert("ticket", "normal", "k3"));
      const [destination] = await db.sql<{ id: string }[]>`
        INSERT INTO prices.destination (name, country, airports, default_nights)
        VALUES ('Tokyo', 'JP', ARRAY['HND', 'NRT'], 5) RETURNING id`;
      await db.sql`INSERT INTO prices.season_note (destination_id, month, adjustment, reason)
                   VALUES (${destination?.id ?? ""}, 9, 0.15, 'typhoon season')`;

      await db.sql.unsafe(await readFile(new URL("sql/partitions.sql", packageRoot), "utf8"));
      // price history: one observation in each partitioned table and one latest row
      await db.sql`INSERT INTO prices.flight_price_obs
                     (observed_at, source, route_id, origin, dest, depart_date, cabin, filter, price_minor, currency)
                   VALUES (now(), 'stub', uuidv7(), 'MNL', 'HND', current_date + 90, 'economy', 'cheapest',
                     2500000, 'PHP')`;
      await db.sql`INSERT INTO prices.hotel_price_obs
                     (observed_at, source, area_id, provider_property_id, check_in, nights, total_minor, currency)
                   VALUES (now(), 'stub', uuidv7(), 'p-1', current_date + 60, 2, 1200000, 'PHP')`;
      await db.sql`INSERT INTO prices.flight_price_latest
                     (route_id, cabin, filter, depart_date, price_minor, currency, observed_at, min_seen_minor)
                   VALUES (uuidv7(), 'economy', 'cheapest', current_date + 90, 2500000, 'PHP', now(), 2400000)`;
      const appTables = (await readCatalog(db.sql, "app")).tables;
      const pricesTables = (await readCatalog(db.sql, "prices")).tables;
      const appBefore = await describeSchema(db.sql, "app");
      const pricesBefore = await describeSchema(db.sql, "prices");
      const appRowsBefore = await dumpRows(db.sql, "app", appTables);
      const pricesRowsBefore = await dumpRows(db.sql, "prices", pricesTables);
      expect(pricesRowsBefore.destination).toHaveLength(1);
      expect(pricesRowsBefore.flight_price_obs).toHaveLength(1);
      expect(pricesRowsBefore.hotel_price_obs).toHaveLength(1);
      expect(pricesRowsBefore.flight_price_latest).toHaveLength(1);

      await db.migrateWith(through.folder);

      // prices: nothing changes (columns, indexes, constraints, enum labels, partitions)
      expect(await describeSchema(db.sql, "prices")).toEqual(pricesBefore);
      expect(await dumpRows(db.sql, "prices", pricesTables)).toEqual(pricesRowsBefore);

      // app schema: only the listed changes, compared by full definition
      const appAfter = await describeSchema(db.sql, "app");
      const diff = (kind: "columns" | "indexes" | "constraints") => ({
        added: appAfter[kind].filter((x) => !appBefore[kind].includes(x)).sort(),
        removed: appBefore[kind].filter((x) => !appAfter[kind].includes(x)).sort(),
      });
      expect(appAfter.enums).toEqual(appBefore.enums);
      expect(appAfter.partitions).toEqual(appBefore.partitions);
      expect(appAfter.routines).toEqual(appBefore.routines);
      expect(appAfter.rowSecurity).toEqual(appBefore.rowSecurity);
      expect(appAfter.policies).toEqual(appBefore.policies);
      expect(pricesBefore.partitions.length, "prices has partitions to compare").toBeGreaterThan(2);
      expect(pricesBefore.rowSecurity.length, "prices has tables to compare").toBeGreaterThan(0);
      expect(pricesBefore.enums.length, "prices has enums to compare").toBeGreaterThan(0);
      expect(
        pricesBefore.routines.some((r) => r.startsWith("ensure_partitions(")),
        "prices has ensure_partitions to compare",
      ).toBe(true);
      expect(diff("columns")).toEqual({
        added: [
          "cost_item.deleted_at timestamp with time zone false ",
          "flight_segment.deleted_at timestamp with time zone false ",
          "flight_segment.live_status_version smallint true 1",
          "notification.payload_version smallint true 1",
          "price_watch.deleted_at timestamp with time zone false ",
          "stop.cost_input_version smallint true 1",
          "trip_city.deleted_at timestamp with time zone false ",
        ],
        removed: [],
      });
      expect(diff("constraints")).toEqual({
        added: [
          "booking booking_id_trip_uq UNIQUE (id, trip_id)",
          "booking_traveler booking_traveler_booking_id_trip_id_booking_id_trip_id_fk FOREIGN KEY (booking_id, trip_id) REFERENCES app.booking(id, trip_id) ON DELETE CASCADE",
          "cost_item cost_item_id_trip_uq UNIQUE (id, trip_id)",
          "cost_share cost_share_cost_item_id_trip_id_cost_item_id_trip_id_fk FOREIGN KEY (cost_item_id, trip_id) REFERENCES app.cost_item(id, trip_id) ON DELETE CASCADE",
          "document document_identity_sensitive_chk CHECK (((kind <> ALL (ARRAY['passport'::app.document_kind, 'visa'::app.document_kind])) OR (sensitivity = 'sensitive'::app.sensitivity)))",
          "flight_segment flight_segment_live_status_version_not_null NOT NULL live_status_version",
          "notification notification_payload_version_not_null NOT NULL payload_version",
          "stop stop_cost_input_version_not_null NOT NULL cost_input_version",
          "stop stop_id_trip_uq UNIQUE (id, trip_id)",
          "stop_attendance stop_attendance_stop_id_trip_id_stop_id_trip_id_fk FOREIGN KEY (stop_id, trip_id) REFERENCES app.stop(id, trip_id) ON DELETE CASCADE",
        ],
        removed: [
          "booking_traveler booking_traveler_booking_id_booking_id_fk FOREIGN KEY (booking_id) REFERENCES app.booking(id) ON DELETE CASCADE",
          "cost_share cost_share_cost_item_id_cost_item_id_fk FOREIGN KEY (cost_item_id) REFERENCES app.cost_item(id) ON DELETE CASCADE",
          "stop_attendance stop_attendance_stop_id_stop_id_fk FOREIGN KEY (stop_id) REFERENCES app.stop(id) ON DELETE CASCADE",
        ],
      });
      expect(diff("indexes")).toEqual({
        added: [
          "booking booking_id_trip_uq CREATE UNIQUE INDEX booking_id_trip_uq ON app.booking USING btree (id, trip_id)",
          "booking_traveler booking_traveler_trip_idx CREATE INDEX booking_traveler_trip_idx ON app.booking_traveler USING btree (trip_id)",
          "cost_item cost_item_id_trip_uq CREATE UNIQUE INDEX cost_item_id_trip_uq ON app.cost_item USING btree (id, trip_id)",
          "cost_share cost_share_trip_idx CREATE INDEX cost_share_trip_idx ON app.cost_share USING btree (trip_id)",
          "price_watch price_watch_trip_idx CREATE INDEX price_watch_trip_idx ON app.price_watch USING btree (trip_id)",
          "stop stop_id_trip_uq CREATE UNIQUE INDEX stop_id_trip_uq ON app.stop USING btree (id, trip_id)",
        ],
        removed: [],
      });

      // app data: unchanged apart from the new version columns (default 1) and the passport repair
      const newColumns: Record<string, Record<string, unknown>> = {
        cost_item: { deleted_at: null },
        flight_segment: { deleted_at: null, live_status_version: 1 },
        notification: { payload_version: 1 },
        price_watch: { deleted_at: null },
        stop: { cost_input_version: 1 },
        trip_city: { deleted_at: null },
      };
      const appRowsAfter = await dumpRows(db.sql, "app", appTables);
      for (const [table, rows] of Object.entries(appRowsAfter)) {
        const extra = newColumns[table];
        const stripped = rows.map((r) => {
          const copy = { ...(r as Record<string, unknown>) };
          for (const [column, value] of Object.entries(extra ?? {})) {
            expect(copy[column], `${table}.${column} default`).toBe(value);
            delete copy[column];
          }
          return copy;
        });
        const expected = (appRowsBefore[table] ?? []).map((r) => {
          const copy = { ...(r as Record<string, unknown>) };
          if (table === "document" && copy.kind === "passport") copy.sensitivity = "sensitive";
          return copy;
        });
        expect(stripped, table).toEqual(expected);
      }
    } finally {
      await db.drop();
    }
  });
});

/* ------------------------------------------------------------------ */
/* AC8                                                                 */
/* ------------------------------------------------------------------ */

describe("documentation", () => {
  it("keeps the schema reference byte-identical and the data-model classification current", async () => {
    const reference = await readFile(new URL("docs/reference/whenture-schema.ts", repoRoot));
    const schema = await readFile(new URL("packages/db/src/schema.ts", repoRoot));
    expect(reference.equals(schema)).toBe(true);

    const doc = await readFile(new URL("docs/whenture-data-model.md", repoRoot), "utf8");
    const rows = [
      ...doc.matchAll(
        /^\| `([a-z_]+)` \| (root|trip|personal|mixed|server_only) \| (yes|no) \|(.*)\|$/gm,
      ),
    ].map((m) => ({
      table: m[1] ?? "",
      cls: m[2] ?? "",
      removable: m[3] === "yes",
      rest: m[4] ?? "",
    }));
    expect(rows.map((r) => r.table).sort()).toEqual(Object.keys(classes).sort());
    for (const r of rows) {
      const rules = classes[r.table];
      expect(r.cls, r.table).toBe(rules?.class);
      expect(r.removable, r.table).toBe(rules?.removable);
      for (const column of Object.keys(rules?.jsonb ?? {}))
        expect(r.rest, r.table).toContain(`\`${column}\``);
      for (const column of Object.keys(rules?.money ?? {}))
        expect(r.rest, r.table).toContain(`\`${column}\``);
      if (rules?.exceptions?.length) expect(r.rest, r.table).toContain("Exception");
    }
    // the table counts quoted in the doc match the migrated database
    const app = await readCatalog(owner, "app");
    expect(app.tables).toHaveLength(rows.length);
  });
});
