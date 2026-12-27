import type { MonthResponse } from "@whenture/contracts";
import { DESTINATION_ID } from "../helpers.ts";

/**
 * Stubbed month responses. February 2027 has 28 days and starts on a Monday. Every price is per
 * traveler in minor units, as the API stores it.
 */

type Day = MonthResponse["days"][number];
type Quote = NonNullable<Day["preferred"]>;

const OBSERVED_AT = "2027-01-10T08:00:00Z";

function quote(priceMinor: number, nights: number | null, currency = "PHP"): Quote {
  return { priceMinor, currency, nights, observedAt: OBSERVED_AT };
}

function iso(month: string, day: number): string {
  return `${month}-${String(day).padStart(2, "0")}`;
}

/** [day, preferred price, preferred nights, cheapest price, cheapest nights]; null price = no quote. */
type Row = [number, number | null, number | null, number | null, number | null];

/**
 * February 2027. Preferred prices run from 3,000,000 (Feb 1) to 6,000,000 (Feb 26), so with
 * `min` 3,000,000 and `max` 6,000,000: cheaper is up to 4,000,000, typical up to 5,000,000 and
 * pricier above. Feb 9 is absent from `days`.
 */
const FEBRUARY_ROWS: Row[] = [
  [1, 3_000_000, 10, 1_980_000, 10],
  [2, 3_200_000, 10, 2_050_000, 9],
  [3, 4_590_000, 10, 3_120_000, 10],
  [4, 5_100_000, 10, 3_300_000, 10],
  [5, null, null, 2_450_000, 10],
  [6, 4_000_000, 8, null, null],
  [7, 5_000_000, 10, 3_000_000, 10],
  [8, 5_600_000, 10, 3_500_000, 10],
  [10, 4_150_000, 12, 2_400_000, 7],
  [11, 3_800_000, 10, 2_600_000, 10],
  [12, 3_900_000, null, 2_500_000, null],
  [13, 4_596_000, 10, 2_900_000, 10],
  [14, 4_400_000, 11, 98_000, 11],
  [15, 3_500_000, 10, 2_200_000, 10],
  [16, 4_700_000, 10, 3_100_000, 10],
  [17, 4_590_000, 10, 3_120_000, 9],
  [18, 5_200_000, 10, 3_400_000, 10],
  [19, 3_300_000, 10, 2_100_000, 10],
  [20, 4_800_000, 10, 3_200_000, 10],
  [21, 5_900_000, 10, 3_800_000, 10],
  [22, 3_600_000, 7, 2_300_000, 7],
  [23, 4_200_000, 10, 2_800_000, 10],
  [24, 5_400_000, 10, 3_600_000, 10],
  [25, 3_100_000, 10, 2_000_000, 10],
  [26, 6_000_000, 10, 3_900_000, 10],
  [27, 4_500_000, 10, 3_000_000, 10],
  [28, 3_700_000, 10, 2_400_000, 10],
];

function day(
  month: string,
  [date, preferred, preferredNights, cheapest, cheapestNights]: Row,
): Day {
  return {
    date: iso(month, date),
    preferred: preferred === null ? null : quote(preferred, preferredNights),
    cheapest: cheapest === null ? null : quote(cheapest, cheapestNights),
  };
}

function response(month: string, days: Day[]): MonthResponse {
  return { destinationId: DESTINATION_ID, origin: "MNL", month, cabin: "economy", days };
}

export const february = response(
  "2027-02",
  FEBRUARY_ROWS.map((row) => day("2027-02", row)),
);

/** The fixture dates each scenario relies on, by role. */
export const FEB = {
  /** Preferred 10 nights, cheapest 10 nights: `₱45.9K 10n` over `₱31.2K 10n`. */
  bothTen: "2027-02-03",
  /** Preferred 12 nights (`₱41.5K 12n`), cheapest 7 nights (`₱24K 7n`). */
  split: "2027-02-10",
  /** `₱46K 10n` over `₱29K 10n` (4,596,000 rounds to 46.0 thousand). */
  roundsUp: "2027-02-13",
  /** A cheapest price under 1,000 whole units: `₱980 11n`. */
  underThousand: "2027-02-14",
  /** Only a cheapest quote. */
  cheapestOnly: "2027-02-05",
  /** Only a preferred quote. */
  preferredOnly: "2027-02-06",
  /** Absent from `days`. */
  absent: "2027-02-09",
  /** Both quotes with `nights: null`. */
  unknownNights: "2027-02-12",
  cheaper: "2027-02-01",
  typical: "2027-02-03",
  pricier: "2027-02-26",
  untiered: "2027-02-05",
} as const;

/** March 2027 (31 days): preferred 3,000,000 + day × 100,000 and cheapest 2,000,000 + day × 50,000. */
export const march = response(
  "2027-03",
  Array.from({ length: 31 }, (_, index) => {
    const date = index + 1;
    return day("2027-03", [date, 3_000_000 + date * 100_000, 10, 2_000_000 + date * 50_000, 10]);
  }),
);

/** February with every date present and no quote at all. */
export const februaryNoQuotes = response(
  "2027-02",
  Array.from({ length: 28 }, (_, index) => day("2027-02", [index + 1, null, null, null, null])),
);

/** February with no dates at all. */
export const februaryNoDays = response("2027-02", []);

/** February whose preferred quotes are in two currencies (PHP and JPY): no date is tiered. */
export const februaryMixedCurrencies = response("2027-02", [
  ...february.days.slice(0, 3),
  {
    date: "2027-02-04",
    preferred: quote(45_900, 10, "JPY"),
    cheapest: quote(31_200, 10, "JPY"),
  },
]);

/**
 * February with the largest safe-integer price on Feb 3: the compact calendar amounts are
 * `₱90,071,992,547K` and `₱45,035,996,274K`, longer than a phone's date column is wide.
 */
export const LONG_AMOUNTS = {
  date: "2027-02-03",
  preferred: "₱90,071,992,547K 10n",
  cheapest: "₱45,035,996,274K 10n",
} as const;

export const februaryLongAmounts = response(
  "2027-02",
  february.days.map((entry) =>
    entry.date === LONG_AMOUNTS.date
      ? {
          date: entry.date,
          preferred: quote(Number.MAX_SAFE_INTEGER, 10),
          cheapest: quote(Math.floor(Number.MAX_SAFE_INTEGER / 2), 10),
        }
      : entry,
  ),
);

/**
 * The calendar's first and last months (`0001-01` and `9999-12`), the months their enabled links
 * open, and two year-0 months (valid route months with no calendar). Year-1 and year-0 months
 * carry no dates: the contracts' date check reads years under 100 as 19xx.
 */
export const boundaryMonths: Record<string, MonthResponse> = {
  "0000-02": response("0000-02", []),
  "0000-12": response("0000-12", []),
  "0001-01": response("0001-01", []),
  "0001-02": response("0001-02", []),
  "9999-11": response("9999-11", [day("9999-11", [30, 3_500_000, 10, 2_200_000, 10])]),
  "9999-12": response("9999-12", [
    day("9999-12", [1, 3_000_000, 10, 2_000_000, 10]),
    day("9999-12", [31, 4_000_000, 10, 2_500_000, 10]),
  ]),
};
