import type { Sql, TransactionSql } from "postgres";

export type SeedIds = {
  userA: string;
  userB: string;
  tripA: string;
  tripB: string;
  bookingA: string;
  costItemA: string;
  stopA: string;
};

type Row = { id: string };

const first = (rows: Row[]): string => {
  const row = rows[0];
  if (!row) throw new Error("insert returned no row");
  return row.id;
};

/** Two users, two trips, and one booking, cost item and stop on trip A. Works on any app schema state. */
export async function seedApp(sql: TransactionSql): Promise<SeedIds> {
  const userA = first(
    await sql<Row[]>`INSERT INTO app.app_user (email) VALUES ('a@example.test') RETURNING id`,
  );
  const userB = first(
    await sql<Row[]>`INSERT INTO app.app_user (email) VALUES ('b@example.test') RETURNING id`,
  );
  const tripA = first(
    await sql<
      Row[]
    >`INSERT INTO app.trip (owner_id, title) VALUES (${userA}, 'Tokyo') RETURNING id`,
  );
  const tripB = first(
    await sql<
      Row[]
    >`INSERT INTO app.trip (owner_id, title) VALUES (${userA}, 'Osaka') RETURNING id`,
  );
  const bookingA = first(
    await sql<Row[]>`INSERT INTO app.booking (trip_id, type, source, created_by)
                     VALUES (${tripA}, 'flight', 'manual', ${userA}) RETURNING id`,
  );
  const costItemA = first(
    await sql<
      Row[]
    >`INSERT INTO app.cost_item (trip_id, category, phase, status, amount_minor, currency, source)
                     VALUES (${tripA}, 'flights', 'pre_trip', 'paid', 1000, 'PHP', 'manual') RETURNING id`,
  );
  const stopA = first(
    await sql<Row[]>`INSERT INTO app.stop (trip_id, sort_key, title, kind, tz, created_by)
                     VALUES (${tripA}, 'a0', 'Senso-ji', 'sight', 'Asia/Tokyo', ${userA}) RETURNING id`,
  );
  return { userA, userB, tripA, tripB, bookingA, costItemA, stopA };
}

/** Runs `fn` in a transaction that is always rolled back, so tests leave the shared database as it was. */
export async function inRollback(
  sql: Sql,
  fn: (tx: TransactionSql) => Promise<void>,
): Promise<void> {
  const marker = new Error("rollback");
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw marker;
    });
  } catch (error) {
    if (error !== marker) throw error;
  }
}

/** The SQLSTATE of a statement that fails, or null if it succeeds. The statement is undone either way it fails. */
export async function failureCode(
  tx: TransactionSql,
  fn: (sp: TransactionSql) => Promise<unknown>,
): Promise<string | null> {
  try {
    await tx.savepoint(async (sp) => {
      await fn(sp);
    });
    return null;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : "unknown";
  }
}
