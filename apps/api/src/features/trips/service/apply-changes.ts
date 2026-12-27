import { TripChange, type TripChangeType, type TripWriteResponse } from "@whenture/contracts";
import {
  type BudgetCost,
  BudgetOverflowError,
  type BudgetStop,
  budgetFigures,
  compareSortKeys,
  decide,
  estimateLines,
  homeTotal,
  sortKeyBetween,
} from "@whenture/core";
import type { CostInput } from "@whenture/db/schema";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { ProblemError } from "../../../problem.ts";
import { budgetInputs } from "../queries.ts";
import { bookingAdd, bookingRemove, bookingUpdate } from "./bookings.ts";
import { defaultZone, liveCities } from "./cities.ts";
import { fileRemove } from "./files.ts";
import { resolvePlace } from "./places.ts";
import {
  bumpVersion,
  checkCityDates,
  checkInsideTrip,
  checkTripDates,
  conflict,
  idUnused,
  invalidRequest,
  lockTrip,
  mapUniqueViolation,
  notFound,
  type RemovedFile,
  type Run,
  rows,
  type ServiceContext,
  type TripState,
  type Tx,
} from "./shared.ts";

const TripChanges = z.array(TripChange).min(1).max(100);

type CostAddChange = Extract<TripChange, { type: "cost.add" }>;
type CostUpdateChange = Extract<TripChange, { type: "cost.update" }>;

/** The policy action each change type needs. Every change edits the plan. */
export const CHANGE_ACTIONS: Readonly<Record<TripChangeType, "plan.edit">> = {
  "trip.update": "plan.edit",
  "trip.delete": "plan.edit",
  "city.add": "plan.edit",
  "city.update": "plan.edit",
  "city.remove": "plan.edit",
  "day.set": "plan.edit",
  "stop.add": "plan.edit",
  "stop.update": "plan.edit",
  "stop.move": "plan.edit",
  "stop.remove": "plan.edit",
  "leg.set": "plan.edit",
  "leg.clear": "plan.edit",
  "cost.add": "plan.edit",
  "cost.update": "plan.edit",
  "cost.remove": "plan.edit",
  "budget.lock": "plan.edit",
  "booking.add": "plan.edit",
  "booking.update": "plan.edit",
  "booking.remove": "plan.edit",
  "file.remove": "plan.edit",
};

type StopRow = {
  id: string;
  date: string | null;
  sortKey: string;
  title: string;
  kind: string;
  durationMin: number;
  fixedStartLocal: string | null;
  tz: string;
  placeId: string | null;
  placeSnapshot: unknown;
  costInput: unknown;
  note: string | null;
};

async function liveStop(run: Run, stopId: string, what = "stop"): Promise<StopRow> {
  const [found] = await rows<StopRow>(
    run.tx,
    sql`SELECT id, date::text AS date, sort_key AS "sortKey", title, kind, duration_min AS "durationMin",
               fixed_start_local::text AS "fixedStartLocal", tz, place_id AS "placeId",
               place_snapshot AS "placeSnapshot", cost_input AS "costInput", note
          FROM app.stop
         WHERE id = ${stopId} AND trip_id = ${run.trip.id} AND deleted_at IS NULL`,
  );
  if (found === undefined) throw notFound(`No such ${what} in this trip`);
  return found;
}

/**
 * The sort key for a stop placed after `afterStopId` (null: first) on `date` (null: the
 * places-to-visit list). `movingId` is left out of the neighbours. Order is computed here, in
 * TypeScript, from the keys.
 */
async function placement(
  run: Run,
  date: string | null,
  afterStopId: string | null,
  movingId: string | null,
): Promise<string> {
  const siblings = (
    await rows<{ id: string; sortKey: string }>(
      run.tx,
      sql`SELECT id, sort_key AS "sortKey" FROM app.stop
           WHERE trip_id = ${run.trip.id} AND deleted_at IS NULL
             AND date IS NOT DISTINCT FROM ${date}::date`,
    )
  )
    .filter((s) => s.id !== movingId)
    .sort((a, b) => compareSortKeys(a.sortKey, b.sortKey));
  if (afterStopId === null) return sortKeyBetween(null, siblings[0]?.sortKey ?? null);
  if (afterStopId === movingId) throw conflict("A stop cannot be placed after itself");
  const anchor = await liveStop(run, afterStopId, "afterStopId stop");
  // Compare the stored ids: two spellings of one UUID (say, different case) are the same stop.
  if (anchor.id === movingId) throw conflict("A stop cannot be placed after itself");
  if (anchor.date !== date) throw conflict("afterStopId is on another day");
  const at = siblings.findIndex((s) => s.id === anchor.id);
  return sortKeyBetween(anchor.sortKey, siblings[at + 1]?.sortKey ?? null);
}

function checkStopDate(run: Run, date: string | null): void {
  if (date !== null) checkInsideTrip(date, run.trip, "A stop's date");
}

function storedCostInput(
  input: { amountMinor: number; currency: string; basis: NonNullable<CostInput["basis"]> } | null,
): CostInput | null {
  return input === null
    ? null
    : {
        v: 1,
        amountMinor: input.amountMinor,
        currency: input.currency,
        basis: input.basis,
        source: "user",
        override: true,
      };
}

async function tripUpdate(run: Run, change: Extract<TripChange, { type: "trip.update" }>) {
  const next: TripState = {
    ...run.trip,
    title: change.title ?? run.trip.title,
    status: change.status ?? run.trip.status,
    startDate: change.startDate === undefined ? run.trip.startDate : change.startDate,
    endDate: change.endDate === undefined ? run.trip.endDate : change.endDate,
    homeCurrency: change.homeCurrency ?? run.trip.homeCurrency,
    paceOverride: change.paceOverride === undefined ? run.trip.paceOverride : change.paceOverride,
  };
  checkTripDates(next.startDate, next.endDate);
  if (next.startDate !== run.trip.startDate || next.endDate !== run.trip.endDate) {
    const [stranded] = await rows<{ cities: number; stops: number }>(
      run.tx,
      sql`SELECT
            (SELECT count(*)::int FROM app.trip_city
              WHERE trip_id = ${run.trip.id} AND deleted_at IS NULL
                AND (${next.startDate}::date IS NULL OR start_date < ${next.startDate}::date
                     OR end_date > ${next.endDate}::date)) AS cities,
            (SELECT count(*)::int FROM app.stop
              WHERE trip_id = ${run.trip.id} AND deleted_at IS NULL AND date IS NOT NULL
                AND (${next.startDate}::date IS NULL OR date < ${next.startDate}::date
                     OR date > ${next.endDate}::date)) AS stops`,
    );
    if ((stranded?.cities ?? 0) > 0)
      throw conflict("The new trip dates would leave a city outside");
    if ((stranded?.stops ?? 0) > 0) {
      throw conflict("The new trip dates would leave a scheduled stop outside");
    }
  }
  await run.tx.execute(sql`
    UPDATE app.trip
       SET title = ${next.title}, status = ${next.status}, start_date = ${next.startDate},
           end_date = ${next.endDate}, home_currency = ${next.homeCurrency},
           pace_override = ${next.paceOverride}, updated_at = now()
     WHERE id = ${run.trip.id}`);
  run.trip = next;
}

async function tripDelete(run: Run) {
  await run.tx.execute(sql`
    UPDATE app.trip SET deleted_at = now(), updated_at = now() WHERE id = ${run.trip.id}`);
  run.deleted = true;
}

async function cityAdd(run: Run, change: Extract<TripChange, { type: "city.add" }>) {
  checkCityDates(change, run.trip);
  await idUnused(run.tx, "trip_city", change.id);
  const cities = await liveCities(run.tx, run.trip.id);
  const sortKey = sortKeyBetween(cities.at(-1)?.sortKey ?? null, null);
  await run.tx.execute(sql`
    INSERT INTO app.trip_city (id, trip_id, name, tz, start_date, end_date, sort_key)
    VALUES (${change.id}, ${run.trip.id}, ${change.name}, ${change.tz}, ${change.startDate},
            ${change.endDate}, ${sortKey})`);
}

async function liveCity(run: Run, cityId: string) {
  const [city] = await rows<{ name: string; tz: string; startDate: string; endDate: string }>(
    run.tx,
    sql`SELECT name, tz, start_date::text AS "startDate", end_date::text AS "endDate"
          FROM app.trip_city WHERE id = ${cityId} AND trip_id = ${run.trip.id} AND deleted_at IS NULL`,
  );
  if (city === undefined) throw notFound("No such city in this trip");
  return city;
}

async function cityUpdate(run: Run, change: Extract<TripChange, { type: "city.update" }>) {
  const city = await liveCity(run, change.cityId);
  const next = {
    name: change.name ?? city.name,
    tz: change.tz ?? city.tz,
    startDate: change.startDate ?? city.startDate,
    endDate: change.endDate ?? city.endDate,
  };
  checkCityDates(next, run.trip);
  await run.tx.execute(sql`
    UPDATE app.trip_city
       SET name = ${next.name}, tz = ${next.tz}, start_date = ${next.startDate}, end_date = ${next.endDate}
     WHERE id = ${change.cityId}`);
}

async function cityRemove(run: Run, change: Extract<TripChange, { type: "city.remove" }>) {
  await liveCity(run, change.cityId);
  await run.tx.execute(
    sql`UPDATE app.trip_city SET deleted_at = now() WHERE id = ${change.cityId}`,
  );
}

async function daySet(run: Run, change: Extract<TripChange, { type: "day.set" }>) {
  checkInsideTrip(change.date, run.trip, "The day");
  const theme = change.theme ?? null;
  const notes = change.notes ?? null;
  const startLocal = change.startLocal ?? null;
  const pace = change.paceOverride ?? null;
  if (theme === null && notes === null && startLocal === null && pace === null) {
    await run.tx.execute(sql`
      DELETE FROM app.trip_day WHERE trip_id = ${run.trip.id} AND date = ${change.date}`);
    return;
  }
  await run.tx.execute(sql`
    INSERT INTO app.trip_day (trip_id, date, theme, notes, start_local, pace_override)
    VALUES (${run.trip.id}, ${change.date}, ${theme}, ${notes}, ${startLocal}, ${pace})
    ON CONFLICT (trip_id, date) DO UPDATE
       SET theme = excluded.theme, notes = excluded.notes, start_local = excluded.start_local,
           pace_override = excluded.pace_override, updated_at = now()`);
}

async function stopAdd(run: Run, change: Extract<TripChange, { type: "stop.add" }>) {
  checkStopDate(run, change.date);
  await idUnused(run.tx, "stop", change.id);
  const sortKey = await placement(run, change.date, change.afterStopId, null);
  const tz = change.tz ?? defaultZone(await liveCities(run.tx, run.trip.id), change.date);
  const place = change.place ? await resolvePlace(run.tx, change.place) : null;
  await run.tx.execute(sql`
    INSERT INTO app.stop (id, trip_id, date, sort_key, place_id, place_snapshot, title, kind,
                          duration_min, fixed_start_local, tz, cost_input, note, created_by)
    VALUES (${change.id}, ${run.trip.id}, ${change.date}, ${sortKey}, ${place?.placeId ?? null},
            ${place ? JSON.stringify(place.snapshot) : null}::jsonb, ${change.title}, ${change.kind},
            ${change.durationMin ?? 60}, ${change.fixedStartLocal ?? null}, ${tz},
            ${change.costInput ? JSON.stringify(storedCostInput(change.costInput)) : null}::jsonb,
            ${change.note ?? null}, ${run.userId})`);
}

async function stopUpdate(run: Run, change: Extract<TripChange, { type: "stop.update" }>) {
  const stop = await liveStop(run, change.stopId);
  let placeId = stop.placeId;
  let snapshot = stop.placeSnapshot;
  if (change.place === null) {
    placeId = null;
    snapshot = null;
  } else if (change.place !== undefined) {
    const place = await resolvePlace(run.tx, change.place);
    placeId = place.placeId;
    snapshot = place.snapshot;
  }
  const costInput =
    change.costInput === undefined ? stop.costInput : storedCostInput(change.costInput);
  await run.tx.execute(sql`
    UPDATE app.stop
       SET title = ${change.title ?? stop.title}, kind = ${change.kind ?? stop.kind},
           duration_min = ${change.durationMin ?? stop.durationMin},
           fixed_start_local = ${change.fixedStartLocal === undefined ? stop.fixedStartLocal : change.fixedStartLocal},
           tz = ${change.tz ?? stop.tz}, place_id = ${placeId},
           place_snapshot = ${snapshot === null ? null : JSON.stringify(snapshot)}::jsonb,
           cost_input = ${costInput === null ? null : JSON.stringify(costInput)}::jsonb,
           note = ${change.note === undefined ? stop.note : change.note},
           version = version + 1, updated_at = now()
     WHERE id = ${stop.id}`);
}

async function stopMove(run: Run, change: Extract<TripChange, { type: "stop.move" }>) {
  const stop = await liveStop(run, change.stopId);
  checkStopDate(run, change.date);
  const sortKey = await placement(run, change.date, change.afterStopId, stop.id);
  await run.tx.execute(sql`
    UPDATE app.stop
       SET date = ${change.date}, sort_key = ${sortKey}, version = version + 1, updated_at = now()
     WHERE id = ${stop.id}`);
}

async function stopRemove(run: Run, change: Extract<TripChange, { type: "stop.remove" }>) {
  const stop = await liveStop(run, change.stopId);
  await run.tx.execute(sql`
    UPDATE app.stop SET deleted_at = now(), version = version + 1, updated_at = now()
     WHERE id = ${stop.id}`);
}

async function legSet(run: Run, change: Extract<TripChange, { type: "leg.set" }>) {
  if (change.fromStopId === change.toStopId) throw conflict("A leg joins two different stops");
  const from = await liveStop(run, change.fromStopId, "leg stop");
  const to = await liveStop(run, change.toStopId, "leg stop");
  if (from.id === to.id) throw conflict("A leg joins two different stops");
  if (from.date === null || to.date === null)
    throw conflict("Both stops of a leg must be scheduled");
  if (from.date !== to.date) throw conflict("Both stops of a leg must be on the same day");
  const options =
    change.minutes === undefined
      ? []
      : [{ mode: change.mode, minutes: change.minutes, source: "manual" }];
  await run.tx.execute(sql`
    INSERT INTO app.leg (trip_id, from_stop_id, to_stop_id, mode, options)
    VALUES (${run.trip.id}, ${from.id}, ${to.id}, ${change.mode}, ${JSON.stringify(options)}::jsonb)
    ON CONFLICT (trip_id, from_stop_id, to_stop_id) DO UPDATE
       SET mode = excluded.mode, options = excluded.options, updated_at = now()`);
}

async function legClear(run: Run, change: Extract<TripChange, { type: "leg.clear" }>) {
  const from = await liveStop(run, change.fromStopId, "leg stop");
  const to = await liveStop(run, change.toStopId, "leg stop");
  await run.tx.execute(sql`
    DELETE FROM app.leg
     WHERE trip_id = ${run.trip.id} AND from_stop_id = ${from.id} AND to_stop_id = ${to.id}`);
}

/** Checks the stop, estimate key and payer a cost names; each must be live in this trip. */
async function checkCostRefs(
  run: Run,
  change: Pick<CostAddChange | CostUpdateChange, "estimateKey" | "stopId" | "paidBy">,
) {
  if (change.estimateKey)
    await liveStop(run, change.estimateKey.slice("stop:".length), "estimateKey stop");
  if (change.stopId) await liveStop(run, change.stopId);
  if (change.paidBy) {
    const member = await rows<{ ok: number }>(
      run.tx,
      sql`SELECT 1 AS ok FROM app.trip_member WHERE trip_id = ${run.trip.id} AND user_id = ${change.paidBy}`,
    );
    if (member.length === 0) throw notFound("paidBy is not a member of this trip");
  }
}

async function costAdd(run: Run, change: CostAddChange) {
  await checkCostRefs(run, change);
  await idUnused(run.tx, "cost_item", change.id);
  await run.tx.execute(sql`
    INSERT INTO app.cost_item (id, trip_id, estimate_key, category, phase, status, amount_minor,
                               currency, paid_by, source, stop_id, spent_on, note)
    VALUES (${change.id}, ${run.trip.id}, ${change.estimateKey ?? null}, ${change.category},
            ${change.phase}, ${change.status}, ${change.amountMinor}, ${change.currency},
            ${change.paidBy ?? null}, 'manual', ${change.stopId ?? null}, ${change.spentOn ?? null},
            ${change.note ?? null})`);
}

type CostRow = {
  id: string;
  source: string;
  estimateKey: string | null;
  category: string;
  phase: string;
  status: string;
  amountMinor: number;
  currency: string;
  paidBy: string | null;
  stopId: string | null;
  spentOn: string | null;
  note: string | null;
};

async function liveManualCost(run: Run, costId: string): Promise<CostRow> {
  const [cost] = await rows<CostRow>(
    run.tx,
    sql`SELECT id, source, estimate_key AS "estimateKey", category, phase, status,
               amount_minor::float8 AS "amountMinor", currency, paid_by AS "paidBy",
               stop_id AS "stopId", spent_on::text AS "spentOn", note
          FROM app.cost_item WHERE id = ${costId} AND trip_id = ${run.trip.id} AND deleted_at IS NULL`,
  );
  if (cost === undefined) throw notFound("No such cost item in this trip");
  if (cost.source !== "manual") throw conflict("Only a manual cost item can be changed here");
  return cost;
}

async function costUpdate(run: Run, change: CostUpdateChange) {
  const cost = await liveManualCost(run, change.costId);
  await checkCostRefs(run, change);
  const pick = <K extends keyof CostRow>(key: K, value: CostRow[K] | undefined): CostRow[K] =>
    value === undefined ? cost[key] : value;
  await run.tx.execute(sql`
    UPDATE app.cost_item
       SET estimate_key = ${pick("estimateKey", change.estimateKey)},
           category = ${pick("category", change.category)}, phase = ${pick("phase", change.phase)},
           status = ${pick("status", change.status)},
           amount_minor = ${pick("amountMinor", change.amountMinor)},
           currency = ${pick("currency", change.currency)}, paid_by = ${pick("paidBy", change.paidBy)},
           stop_id = ${pick("stopId", change.stopId)}, spent_on = ${pick("spentOn", change.spentOn)},
           note = ${pick("note", change.note)}, updated_at = now()
     WHERE id = ${cost.id}`);
}

async function costRemove(run: Run, change: Extract<TripChange, { type: "cost.remove" }>) {
  const cost = await liveManualCost(run, change.costId);
  await run.tx.execute(sql`
    UPDATE app.cost_item SET deleted_at = now(), updated_at = now() WHERE id = ${cost.id}`);
}

/** Writes an immutable estimate snapshot and points the working budget at it. */
async function budgetLock(run: Run) {
  const stops = await rows<BudgetStop>(
    run.tx,
    sql`SELECT id, kind, date::text AS date, cost_input AS "costInput" FROM app.stop
         WHERE trip_id = ${run.trip.id} AND deleted_at IS NULL AND date IS NOT NULL
           AND cost_input IS NOT NULL`,
  );
  const [members] = await rows<{ n: number }>(
    run.tx,
    sql`SELECT count(*)::int AS n FROM app.trip_member WHERE trip_id = ${run.trip.id}`,
  );
  const lines = estimateLines(stops, members?.n ?? 0);
  const total = homeTotal(lines, run.trip.homeCurrency);
  const [snapshot] = await rows<{ id: string }>(
    run.tx,
    sql`INSERT INTO app.estimate_snapshot (trip_id, reason, lines, total_minor, currency, trip_version)
        VALUES (${run.trip.id}, 'budget_set', ${JSON.stringify(lines)}::jsonb, ${total.amountMinor},
                ${run.trip.homeCurrency}, ${run.nextVersion})
        RETURNING id`,
  );
  await run.tx.execute(sql`
    INSERT INTO app.budget (trip_id, amount_minor, currency, snapshot_id, set_by)
    VALUES (${run.trip.id}, ${total.amountMinor}, ${run.trip.homeCurrency}, ${snapshot?.id ?? null},
            ${run.userId})
    ON CONFLICT (trip_id) DO UPDATE
       SET amount_minor = excluded.amount_minor, currency = excluded.currency,
           snapshot_id = excluded.snapshot_id, set_by = excluded.set_by, created_at = now()`);
}

/** The change types that can move a budget figure. */
const BUDGET_CHANGES: ReadonlySet<TripChangeType> = new Set<TripChangeType>([
  "stop.add",
  "stop.update",
  "stop.move",
  "stop.remove",
  "cost.add",
  "cost.update",
  "cost.remove",
  "budget.lock",
  "booking.add",
  "booking.update",
  "booking.remove",
]);

/**
 * After a batch that can move a budget figure, computes the working budget as the read would and
 * fails with `BudgetOverflowError` when a figure is beyond a safe integer, so the batch rolls back.
 */
async function checkBudgetFits(run: Run): Promise<void> {
  const inputs = await budgetInputs(run.tx, run.trip.id, run.userId);
  if (inputs === undefined) return;
  const lines = estimateLines(inputs.stops as BudgetStop[], inputs.members);
  budgetFigures(lines, inputs.costs as BudgetCost[], inputs.homeCurrency);
}

async function applyOne(run: Run, change: TripChange): Promise<void> {
  switch (change.type) {
    case "trip.update":
      return await tripUpdate(run, change);
    case "trip.delete":
      return await tripDelete(run);
    case "city.add":
      return await cityAdd(run, change);
    case "city.update":
      return await cityUpdate(run, change);
    case "city.remove":
      return await cityRemove(run, change);
    case "day.set":
      return await daySet(run, change);
    case "stop.add":
      return await stopAdd(run, change);
    case "stop.update":
      return await stopUpdate(run, change);
    case "stop.move":
      return await stopMove(run, change);
    case "stop.remove":
      return await stopRemove(run, change);
    case "leg.set":
      return await legSet(run, change);
    case "leg.clear":
      return await legClear(run, change);
    case "cost.add":
      return await costAdd(run, change);
    case "cost.update":
      return await costUpdate(run, change);
    case "cost.remove":
      return await costRemove(run, change);
    case "budget.lock":
      return await budgetLock(run);
    case "booking.add":
      return await bookingAdd(run, change);
    case "booking.update":
      return await bookingUpdate(run, change);
    case "booking.remove":
      return await bookingRemove(run, change);
    case "file.remove":
      return await fileRemove(run, change);
  }
}

/**
 * Applies a batch of changes to one trip, in order, inside the caller's transaction:
 * 1. locks the live trip row `FOR UPDATE`, so writes to one trip are serialized;
 * 2. loads the caller's membership `FOR SHARE` (not a live member of a live trip: 404);
 * 3. per change: `decide` (403 `forbidden`), resolve every reference to a live row of this trip
 *    (404), check new ids are unused (409), then apply;
 * 4. after a change that can move a budget figure, checks every figure is a safe integer (409);
 * 5. bumps `trip.version` once.
 * Any error leaves the caller to roll the whole batch back. No port or network call happens here:
 * each file the batch removes is added to `removedFiles`, whose objects the caller deletes once it
 * has committed.
 */
export async function applyTripChanges(
  tx: Tx,
  context: ServiceContext,
  tripId: string,
  changes: unknown,
  removedFiles: RemovedFile[] = [],
): Promise<TripWriteResponse> {
  const parsed = TripChanges.safeParse(changes);
  if (!parsed.success) throw invalidRequest(parsed.error);
  return await mapUniqueViolation(async () => {
    const { trip, actor } = await lockTrip(tx, context, tripId);
    const run: Run = {
      tx,
      userId: context.userId,
      trip,
      nextVersion: trip.version + 1,
      deleted: false,
      removedFiles,
    };
    try {
      for (const change of parsed.data) {
        if (run.deleted) throw notFound("The trip is deleted");
        if (!decide(actor, CHANGE_ACTIONS[change.type], { tripId }).allowed) {
          throw new ProblemError("forbidden", { detail: `Your role cannot apply ${change.type}` });
        }
        await applyOne(run, change);
      }
      if (!run.deleted && parsed.data.some((change) => BUDGET_CHANGES.has(change.type))) {
        await checkBudgetFits(run);
      }
    } catch (error) {
      if (error instanceof BudgetOverflowError) {
        throw conflict("A budget figure would be beyond the largest safe integer");
      }
      throw error;
    }
    return { tripId, tripVersion: await bumpVersion(tx, trip) };
  });
}
