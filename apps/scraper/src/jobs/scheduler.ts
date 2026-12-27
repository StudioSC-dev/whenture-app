import type { Db } from "@whenture/db";
import { scrapeJob } from "@whenture/db/schema";
import { addDays, addMonths, daysBetween, endOfMonth, manilaDay, weekday } from "../dates.ts";
import type { Logger } from "../log.ts";
import {
  type Cabin,
  type FareFilter,
  HOTEL_RESULTS_LIMIT,
  type PriceSource,
  type SourceId,
} from "../sources/types.ts";
import type { ExactDateWatch } from "../watchlist/exact-dates.ts";
import {
  type Clock,
  DEFAULT_DAILY_JOB_CAP,
  type JobKind,
  type Random,
  type SchedulingWindow,
  schedulingWindow,
  spreadIn,
} from "./pacing.ts";
import {
  dedupeKey,
  type ExactDatesParams,
  type HotelSearchParams,
  type MonthCalendarParams,
} from "./params.ts";
import {
  cancelJobs,
  insertRotationJobs,
  loadLastTried,
  loadPacedJobs,
  loadsOnDay,
  planRotation,
} from "./rotation.ts";

/** Months of departures the calendars cover, in windows of this many months. */
export const CALENDAR_MONTHS = 12;
export const CALENDAR_WINDOW_MONTHS = 2;
/** watch_hotel_area has no priority column; hotel jobs sit behind most flight work. */
export const HOTEL_PRIORITY = 5;
export const HOTEL_NIGHTS = 2;
/** Hotel stays cover the next 6 months, one weekend stay each (owner decision, 17 Nov 2026). */
export const HOTEL_MONTHS = 6;
/** Exact-date checks use the cheapest fare filter (the itineraries list every airline). */
export const EXACT_DATES_FILTER: FareFilter = "cheapest";

export type RouteRow = {
  id: string;
  destination: string;
  origin: string;
  airports: string[];
  cabins: Cabin[];
  filters: FareFilter[];
  nights: number;
  everyDays: number;
  priority: number;
};

export type HotelAreaRow = {
  id: string;
  city: string;
  area: string;
  hotelClass: number;
  everyDays: number;
  pinnedProviderIds: string[];
};

export type PlannedJob = {
  source: SourceId;
  kind: JobKind;
  params: MonthCalendarParams | ExactDatesParams | HotelSearchParams;
  scheduledFor: Date;
  priority: number;
  dedupeKey: string;
};

/** Last day a watch was scheduled, keyed `source:kind:watchId`. */
export type LastDays = ReadonlyMap<string, string>;

export function lastDayKey(source: SourceId, kind: JobKind, watchId: string): string {
  return `${source}:${kind}:${watchId}`;
}

/**
 * Pure: a watch is due on `day` when it was never scheduled, was scheduled for that same day
 * (re-inserting is a no-op thanks to the dedupe key), or `everyDays` have passed.
 */
export function isDue(lastDay: string | undefined, day: string, everyDays: number): boolean {
  if (lastDay === undefined || lastDay === day) return true;
  return daysBetween(lastDay, day) >= everyDays;
}

/**
 * Pure: 2-month departure windows covering the next 12 months, from `day` to the end of the
 * eleventh month after it. The first window starts on `day`; the rest on the 1st.
 */
export function calendarWindows(day: string): { windowStart: string; windowEnd: string }[] {
  const windows: { windowStart: string; windowEnd: string }[] = [];
  for (let m = 0; m < CALENDAR_MONTHS; m += CALENDAR_WINDOW_MONTHS) {
    windows.push({
      windowStart: m === 0 ? day : addMonths(day, m),
      windowEnd: endOfMonth(addMonths(day, m + CALENDAR_WINDOW_MONTHS - 1)),
    });
  }
  return windows;
}

function firstOnOrAfter(from: string, dow: number): string {
  return addDays(from, (dow - weekday(from) + 7) % 7);
}

/**
 * Pure: per month for the next 6, one weekend stay (from the first Friday), 2 nights, never
 * checking in before tomorrow.
 */
export function hotelStays(day: string): { checkIn: string; nights: number; stay: "weekend" }[] {
  const tomorrow = addDays(day, 1);
  const stays: { checkIn: string; nights: number; stay: "weekend" }[] = [];
  for (let m = 0; m < HOTEL_MONTHS; m++) {
    const first = addMonths(day, m);
    const from = daysBetween(first, tomorrow) > 0 ? tomorrow : first;
    stays.push({ checkIn: firstOnOrAfter(from, 5), nights: HOTEL_NIGHTS, stay: "weekend" });
  }
  return stays;
}

export type PlanInput = {
  now: Date;
  random: Random;
  /** SCRAPER_PACING_SCALE: shrinks the spread inside a window for dry runs. */
  scale: number;
  sources: readonly PriceSource[];
  routes: readonly RouteRow[];
  hotelAreas: readonly HotelAreaRow[];
  exactDates: readonly ExactDateWatch[];
  lastDays: LastDays;
};

/**
 * Pure: the jobs one scheduler tick wants queued. Month calendars per route, cabin, filter and
 * window; exact-date checks per planned trip, cabin and slot (twice a day, priority 1); hotel stays
 * per area. Each job is placed at a random time inside its kind's window. A source gets only the
 * kinds its capabilities allow, so a source with every capability off gets nothing, and only the
 * month calendars its `monthCalendarUnsupported` accepts. For a paced source the month calendars
 * are every route-window, due or not: the tick hands them to the rotation (rotation.ts), which
 * picks the few that are queued.
 */
export function planJobs(input: PlanInput): PlannedJob[] {
  const jobs: PlannedJob[] = [];
  const place = (w: { start: Date; end: Date }) => spreadIn(w, input.random, input.scale);

  for (const source of input.sources) {
    if (source.capabilities.monthCalendar) {
      const w = schedulingWindow("month_calendar", input.now);
      for (const route of input.routes) {
        const last = input.lastDays.get(lastDayKey(source.id, "month_calendar", route.id));
        // A paced source's rotation weighs every_days itself, so all its route-windows are planned.
        if (source.paced !== true && !isDue(last, w.day, route.everyDays)) continue;
        for (const cabin of route.cabins) {
          for (const filter of route.filters) {
            for (const win of calendarWindows(w.day)) {
              const params: MonthCalendarParams = {
                v: 1,
                routeId: route.id,
                origin: route.origin,
                dest: route.airports.join(","),
                cabin,
                filter,
                nights: route.nights,
                ...win,
              };
              const { v: _v, routeId: _r, ...query } = params;
              // Combinations the source can't ask for yet wait instead of failing every day.
              if (source.monthCalendarUnsupported?.(query) != null) continue;
              jobs.push({
                source: source.id,
                kind: "month_calendar",
                params,
                scheduledFor: place(w),
                priority: route.priority,
                dedupeKey: dedupeKey(source.id, "month_calendar", params, w.day),
              });
            }
          }
        }
      }
    }

    if (source.capabilities.exactDates) {
      const w = schedulingWindow("exact_dates", input.now);
      for (const watch of input.exactDates) {
        if (watch.departDate < w.day) continue;
        const route = input.routes.find((r) => r.destination === watch.destination);
        for (const [slot, slotRange] of slots(w, watch.timesPerDay).entries()) {
          if (slotRange === null) continue;
          for (const cabin of watch.cabins) {
            const params: ExactDatesParams = {
              v: 1,
              routeId: route?.id ?? null,
              origin: watch.origin,
              dest: watch.airports.join(","),
              departDate: watch.departDate,
              returnDate: watch.returnDate,
              cabin,
              filter: EXACT_DATES_FILTER,
              slot,
            };
            jobs.push({
              source: source.id,
              kind: "exact_dates",
              params,
              scheduledFor: place(slotRange),
              priority: watch.priority,
              dedupeKey: dedupeKey(source.id, "exact_dates", params, w.day),
            });
          }
        }
      }
    }

    if (source.capabilities.hotelSearch) {
      const w = schedulingWindow("hotel_search", input.now);
      for (const area of input.hotelAreas) {
        const last = input.lastDays.get(lastDayKey(source.id, "hotel_search", area.id));
        if (!isDue(last, w.day, area.everyDays)) continue;
        for (const stay of hotelStays(w.day)) {
          const params: HotelSearchParams = {
            v: 1,
            areaId: area.id,
            city: area.city,
            area: area.area,
            checkIn: stay.checkIn,
            nights: stay.nights,
            hotelClass: area.hotelClass,
            stay: stay.stay,
            limit: HOTEL_RESULTS_LIMIT,
            pinnedProviderIds: area.pinnedProviderIds,
          };
          jobs.push({
            source: source.id,
            kind: "hotel_search",
            params,
            scheduledFor: place(w),
            priority: HOTEL_PRIORITY,
            dedupeKey: dedupeKey(source.id, "hotel_search", params, w.day),
          });
        }
      }
    }
  }
  // Late in a month two hotel stays can land on the same check-in; keep one.
  const seen = new Set<string>();
  return jobs.filter((j) => !seen.has(j.dedupeKey) && seen.add(j.dedupeKey));
}

/**
 * Pure: the day's window cut into `count` equal slots, each clipped to start no earlier than now.
 * A slot that has already passed is null (that check waits for tomorrow).
 */
export function slots(w: SchedulingWindow, count: number): ({ start: Date; end: Date } | null)[] {
  const from = w.windowStart.getTime();
  const len = (w.windowEnd.getTime() - from) / count;
  return Array.from({ length: count }, (_, i) => {
    const end = from + len * (i + 1);
    const start = Math.max(from + len * i, w.start.getTime());
    return start < end ? { start: new Date(start), end: new Date(end) } : null;
  });
}

/** Active routes with their destination name. */
export async function loadRoutes(db: Db): Promise<RouteRow[]> {
  return db.$client<RouteRow[]>`
    SELECT r.id, d.name AS destination, r.origin, r.airports, r.cabins::text[] AS cabins,
           r.filters::text[] AS filters, r.nights, r.every_days AS "everyDays", r.priority
      FROM prices.watch_route r JOIN prices.destination d ON d.id = r.destination_id
     WHERE r.active
     ORDER BY r.priority, d.name`;
}

export async function loadHotelAreas(db: Db): Promise<HotelAreaRow[]> {
  return db.$client<HotelAreaRow[]>`
    SELECT a.id, d.name AS city, a.area, a.hotel_class AS "hotelClass",
           a.every_days AS "everyDays", a.pinned_provider_ids AS "pinnedProviderIds"
      FROM prices.watch_hotel_area a JOIN prices.destination d ON d.id = a.destination_id
     WHERE a.active
     ORDER BY d.name, a.area`;
}

/** The last scheduled day per watch, from the dedupe keys of the last 30 days of jobs. */
export async function loadLastDays(db: Db): Promise<Map<string, string>> {
  const rows = await db.$client<
    { source: SourceId; kind: JobKind; watchId: string; lastDay: string }[]
  >`
    SELECT source, kind::text AS kind,
           coalesce(params->>'routeId', params->>'areaId') AS "watchId",
           max(split_part(dedupe_key, ':', 4)) AS "lastDay"
      FROM prices.scrape_job
     WHERE created_at > now() - interval '30 days'
       AND kind IN ('month_calendar', 'hotel_search')
     GROUP BY 1, 2, 3`;
  return new Map(rows.map((r) => [lastDayKey(r.source, r.kind, r.watchId), r.lastDay]));
}

const INSERT_CHUNK = 500;

/** Inserts jobs with ON CONFLICT DO NOTHING on the dedupe key; returns how many were new. */
export async function insertJobs(db: Db, jobs: readonly PlannedJob[]): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < jobs.length; i += INSERT_CHUNK) {
    const rows = await db
      .insert(scrapeJob)
      .values(
        jobs.slice(i, i + INSERT_CHUNK).map((j) => ({
          source: j.source,
          kind: j.kind,
          params: j.params,
          scheduledFor: j.scheduledFor,
          priority: j.priority,
          dedupeKey: j.dedupeKey,
        })),
      )
      .onConflictDoNothing({ target: scrapeJob.dedupeKey })
      .returning({ id: scrapeJob.id });
    inserted += rows.length;
  }
  return inserted;
}

export type SchedulerDeps = {
  db: Db;
  sources: readonly PriceSource[];
  exactDates: readonly ExactDateWatch[];
  clock: Clock;
  random: Random;
  scale: number;
  log: Logger;
  /** SCRAPER_DAILY_JOB_CAP: page loads per Manila day for a paced source. Default 6. */
  dailyJobCap?: number;
};

export type TickResult = { planned: number; inserted: number; partitionsEnsured: boolean };

/**
 * Watchlist to scrape_job rows; `prices.ensure_partitions(3)` on the first tick of each day. A
 * paced source's month calendars are queued by rotation, so its queue holds at most the day's
 * remaining page loads, one job per route-window.
 */
export class Scheduler {
  readonly #deps: SchedulerDeps;
  #partitionsDay: string | null = null;

  constructor(deps: SchedulerDeps) {
    this.#deps = deps;
  }

  async tick(): Promise<TickResult> {
    const { db, log } = this.#deps;
    const now = this.#deps.clock();
    const today = manilaDay(now);

    let partitionsEnsured = false;
    if (this.#partitionsDay !== today) {
      await db.$client`SELECT prices.ensure_partitions(3)`;
      this.#partitionsDay = today;
      partitionsEnsured = true;
    }

    const [routes, hotelAreas, lastDays] = await Promise.all([
      loadRoutes(db),
      loadHotelAreas(db),
      loadLastDays(db),
    ]);
    const jobs = planJobs({
      now,
      random: this.#deps.random,
      scale: this.#deps.scale,
      sources: this.#deps.sources,
      routes,
      hotelAreas,
      exactDates: this.#deps.exactDates,
      lastDays,
    });
    // A paced source's month calendars go through the rotation; everything else is queued as is.
    const rotated = (j: PlannedJob) =>
      j.kind === "month_calendar" &&
      this.#deps.sources.some((s) => s.id === j.source && s.paced === true);
    const direct = jobs.filter((j) => !rotated(j));
    const directInserted = direct.length === 0 ? 0 : await insertJobs(db, direct);
    let inserted = directInserted;
    for (const source of this.#deps.sources) {
      if (source.paced !== true || !source.capabilities.monthCalendar) continue;
      inserted += await this.#rotate(
        source.id,
        jobs.filter((j) => rotated(j) && j.source === source.id),
        routes,
        now,
      );
    }
    log("scheduler tick", {
      day: today,
      planned: jobs.length,
      inserted,
      deduped: direct.length - directInserted,
      partitionsEnsured,
    });
    return { planned: jobs.length, inserted, partitionsEnsured };
  }

  /** One paced source's month-calendar queue: cancels and inserts per `planRotation`. */
  async #rotate(
    source: SourceId,
    candidates: readonly PlannedJob[],
    routes: readonly RouteRow[],
    now: Date,
  ): Promise<number> {
    const { db, log } = this.#deps;
    const window = schedulingWindow("month_calendar", now);
    const [jobs, lastTried, loads] = await Promise.all([
      loadPacedJobs(db, source),
      loadLastTried(db, source, now),
      loadsOnDay(db, source, window.day),
    ]);
    const cap = this.#deps.dailyJobCap ?? DEFAULT_DAILY_JOB_CAP;
    const plan = planRotation({
      window,
      now,
      random: this.#deps.random,
      scale: this.#deps.scale,
      candidates,
      everyDays: new Map(routes.map((r) => [r.id, r.everyDays])),
      jobs,
      lastTried,
      loadsOnDay: loads,
      cap,
    });
    const cancelled = plan.cancel.length === 0 ? 0 : await cancelJobs(db, plan.cancel);
    const inserted = await insertRotationJobs(db, plan.insert);
    if (cancelled > 0 || inserted > 0) {
      const reasons: Record<string, number> = {};
      for (const c of plan.cancel) reasons[c.reason] = (reasons[c.reason] ?? 0) + 1;
      log("rotation", {
        source,
        day: window.day,
        cap,
        loadsOnDay: loads,
        routeWindows: candidates.length,
        kept: plan.keep.length,
        inserted,
        cancelled,
        reasons,
      });
    }
    return inserted;
  }
}
