import {
  type Cabin,
  type MonthDay,
  type MonthResponse,
  type Quote,
  type Reason,
  ReasonsV1,
  Score,
  type YearDestination,
  type YearMonthCell,
  type YearResponse,
} from "@whenture/contracts";
import { ProblemError } from "../../problem.ts";
import type { AppDeps } from "../../types.ts";
import { type MonthRow, readMonth, readYear, type YearRow } from "./queries.ts";

type ServiceDeps = Pick<AppDeps, "db" | "log" | "now">;

/** Under this many days of price history a score is an early estimate. */
const EARLY_ESTIMATE_DAYS = 60;
const MONTHS_IN_YEAR_VIEW = 12;
const ZONE = "Asia/Manila";

const manilaMonth = new Intl.DateTimeFormat("en-CA", {
  timeZone: ZONE,
  year: "numeric",
  month: "2-digit",
});

/** The month `at` falls in, in Asia/Manila, as `YYYY-MM`. */
export function currentManilaMonth(at: Date): string {
  const parts = manilaMonth.formatToParts(at);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  return `${year}-${month}`;
}

function splitMonth(month: string): { year: number; month: number } {
  const [year, m] = month.split("-").map(Number);
  return { year: year ?? 0, month: m ?? 0 };
}

const pad = (value: number, width: number) => String(value).padStart(width, "0");

/** `count` consecutive months from `from`, as `YYYY-MM`. */
export function monthsFrom(from: string, count: number): string[] {
  const start = splitMonth(from);
  return Array.from({ length: count }, (_, i) => {
    const index = start.year * 12 + (start.month - 1) + i;
    return `${pad(Math.floor(index / 12), 4)}-${pad((index % 12) + 1, 2)}`;
  });
}

/** Every date of the month, as `YYYY-MM-DD`. */
export function datesOf(month: string): string[] {
  const { year, month: m } = splitMonth(month);
  const days = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return Array.from({ length: days }, (_, i) => `${month}-${pad(i + 1, 2)}`);
}

const emptyCell = (month: string): YearMonthCell => ({
  month,
  score: null,
  earlyEstimate: false,
  reasons: [],
});

/** A row's reasons when they are version 1 and valid; otherwise null. */
function validReasons(row: YearRow): Reason[] | null {
  if (row.reasonsVersion !== 1) return null;
  const parsed = ReasonsV1.safeParse(row.reasons);
  return parsed.success ? parsed.data : null;
}

/**
 * The year view: every destination (local ones only with `local`), 12 months each from `from`
 * (default: this month in Manila). A month with no score row is `score: null`. Reasons that are
 * not valid version 1 are served as `[]`, with one warn line for the whole request.
 */
export async function getYear(
  deps: ServiceDeps,
  input: { from?: string | undefined; local?: boolean | undefined; requestId?: string },
): Promise<YearResponse> {
  const from = input.from ?? currentManilaMonth(deps.now());
  const months = monthsFrom(from, MONTHS_IN_YEAR_VIEW);
  const rows = await readYear(deps.db, { from, local: input.local ?? false });

  const destinations: YearDestination[] = [];
  const byId = new Map<string, Map<string, YearMonthCell>>();
  const invalid: { destinationId: string; month: string; reasonsVersion: number | null }[] = [];

  for (const row of rows) {
    let cells = byId.get(row.destinationId);
    if (cells === undefined) {
      cells = new Map();
      byId.set(row.destinationId, cells);
      destinations.push({
        id: row.destinationId,
        name: row.name,
        country: row.country,
        isLocal: row.isLocal,
        months: [],
      });
    }
    if (row.month === null) continue;
    const score = Score.parse(row.score);
    let reasons = validReasons(row);
    if (reasons === null) {
      invalid.push({
        destinationId: row.destinationId,
        month: row.month,
        reasonsVersion: row.reasonsVersion,
      });
      reasons = [];
    }
    cells.set(row.month, {
      month: row.month,
      score,
      earlyEstimate: row.historyDays !== null && row.historyDays < EARLY_ESTIMATE_DAYS,
      reasons,
    });
  }

  for (const destination of destinations) {
    const cells = byId.get(destination.id);
    destination.months = months.map((month) => cells?.get(month) ?? emptyCell(month));
  }

  if (invalid.length > 0) {
    deps.log.warn(
      { id: input.requestId, rows: invalid },
      "window_score reasons not valid version 1; served as []",
    );
  }

  return { from, months, destinations };
}

type Filter = "preferred" | "cheapest";

function toQuote(row: MonthRow): Quote {
  const { priceMinor, currency, observedAt } = row;
  if (priceMinor === null || currency === null || observedAt === null) {
    throw new Error("flight_price_latest row is missing a value");
  }
  if (!Number.isSafeInteger(priceMinor)) {
    // A 500, never a rounded price.
    throw new Error("flight_price_latest.price_minor is not a safe integer");
  }
  return { priceMinor, currency, nights: row.nights, observedAt };
}

/**
 * The month view: every date of the month with the route's stored quote per fare filter, or
 * null. 404 when the destination does not exist or has no active route from `origin` that
 * includes the cabin.
 */
export async function getMonth(
  deps: ServiceDeps,
  input: { destinationId: string; origin: string; cabin: Cabin; month: string },
): Promise<MonthResponse> {
  const rows = await readMonth(deps.db, input);
  if (rows.length === 0) throw new ProblemError("not_found");

  const byDate = new Map<string, Partial<Record<Filter, Quote>>>();
  for (const row of rows) {
    if (row.filter === null || row.date === null) continue;
    if (row.filter !== "preferred" && row.filter !== "cheapest") {
      throw new Error("flight_price_latest.filter has an unknown value");
    }
    const quotes = byDate.get(row.date) ?? {};
    quotes[row.filter] = toQuote(row);
    byDate.set(row.date, quotes);
  }

  const days: MonthDay[] = datesOf(input.month).map((date) => {
    const quotes = byDate.get(date);
    return { date, preferred: quotes?.preferred ?? null, cheapest: quotes?.cheapest ?? null };
  });

  return {
    destinationId: input.destinationId,
    origin: input.origin,
    month: input.month,
    cabin: input.cabin,
    days,
  };
}
