import type { Score } from "@whenture/contracts";
import type { YearResponse } from "./year-api.ts";

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** The full month name of a `YYYY-MM` value. */
function monthName(month: string): string {
  const name = MONTH_NAMES[Number(month.slice(5, 7)) - 1];
  if (name === undefined) throw new Error(`not a YYYY-MM month: ${month}`);
  return name;
}

/** Three letters, as the "Today:" label shows it: `2027-02` is `Feb`. */
export function shortMonth(month: string): string {
  return monthName(month).slice(0, 3);
}

/** The column header: `2027-02` is `FEB`. */
export function headerMonth(month: string): string {
  return shortMonth(month).toUpperCase();
}

/** `2027-02` is `February 2027`. */
export function longMonth(month: string): string {
  return `${monthName(month)} ${month.slice(0, 4)}`;
}

export const SCORE_LABELS = {
  good: "Good time to go",
  ok: "Okay, mixed",
  avoid: "Avoid: crowds or price",
} as const satisfies Record<Score, string>;

export const NO_ESTIMATE_LABEL = "No estimate yet";

export function scoreLabel(score: Score | null): string {
  return score === null ? NO_ESTIMATE_LABEL : SCORE_LABELS[score];
}

/** A cell link's accessible name: `Tokyo, February 2027: Good time to go, early estimate`. */
export function cellLabel(
  name: string,
  month: string,
  score: Score | null,
  earlyEstimate: boolean,
): string {
  const label = `${name}, ${longMonth(month)}: ${scoreLabel(score)}`;
  return earlyEstimate ? `${label}, early estimate` : label;
}

export interface GridCell {
  month: string;
  score: Score | null;
  earlyEstimate: boolean;
  /** True when the response had no cell for this column. */
  missing: boolean;
  label: string;
}

export interface GridRow {
  id: string;
  name: string;
  cells: GridCell[];
}

/**
 * One row per destination in response order, one cell per column in the order of the response's
 * `months`. Each cell is matched to its column by `month`; a column with no cell is "No estimate
 * yet".
 */
export function gridRows(response: YearResponse): GridRow[] {
  return response.destinations.map((destination) => {
    const byMonth = new Map(destination.months.map((cell) => [cell.month, cell]));
    return {
      id: destination.id,
      name: destination.name,
      cells: response.months.map((month) => {
        const cell = byMonth.get(month);
        const score = cell?.score ?? null;
        const earlyEstimate = cell?.earlyEstimate ?? false;
        return {
          month,
          score,
          earlyEstimate,
          missing: cell === undefined,
          label: cellLabel(destination.name, month, score, earlyEstimate),
        };
      }),
    };
  });
}
