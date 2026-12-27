import type { YearResponse } from "@whenture/contracts";

/** Stubbed year responses. `from` is fixed, so the "this month" column is too. */
export const FROM = "2026-11";

/** The 12 months from FROM, in order. */
export const MONTHS = Array.from({ length: 12 }, (_, index) => {
  const date = new Date(Date.UTC(2026, 10 + index, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
});

export const TOKYO_ID = "0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e01";
export const HONG_KONG_ID = "0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e02";
export const CORON_ID = "0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e03";
export const SIARGAO_ID = "0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e04";

type Cell = YearResponse["destinations"][number]["months"][number];
type Destination = YearResponse["destinations"][number];

const SCORES = ["good", "ok", "avoid"] as const;

function cell(month: string, score: Cell["score"], earlyEstimate = false): Cell {
  return { month, score, earlyEstimate, reasons: [] };
}

function at(index: number): string {
  const month = MONTHS[index];
  if (month === undefined) throw new Error(`no month at ${index}`);
  return month;
}

/** Twelve scored cells in column order, cycling good, ok, avoid; none early. */
function plainCells(): Cell[] {
  return MONTHS.map((month, index) => cell(month, SCORES[index % 3] ?? "good"));
}

function destination(
  id: string,
  name: string,
  country: string,
  isLocal: boolean,
  months: Cell[],
): Destination {
  return { id, name, country, isLocal, months };
}

/**
 * The AC2 fixture's Tokyo row: good, ok, avoid, a null score, early estimates and one missing month
 * (MONTHS[2], placed before scored months), with the supplied cells out of column order.
 */
export const TOKYO_CELLS: Cell[] = [
  cell(at(5), "good"),
  cell(at(1), "good", true),
  cell(at(0), "ok"),
  cell(at(4), null),
  cell(at(3), "avoid"),
  cell(at(11), "ok"),
  cell(at(7), "avoid", true),
  cell(at(6), "good"),
  cell(at(9), null, true),
  cell(at(8), "ok"),
  cell(at(10), "good"),
];

/** Months of the AC2 fixture's Tokyo row, by role. */
export const TOKYO = {
  name: "Tokyo",
  good: at(5),
  ok: at(0),
  avoid: at(3),
  nullScore: at(4),
  missing: at(2),
  early: [at(1), at(7), at(9)],
  /** A scored early estimate. */
  earlyScored: at(1),
  /** A null score that is also an early estimate. */
  earlyNull: at(9),
};

/** Two destinations whose cells cover every case. Hong Kong has one early cell. */
export const gridYear: YearResponse = {
  from: FROM,
  months: [...MONTHS],
  destinations: [
    destination(TOKYO_ID, "Tokyo", "Japan", false, TOKYO_CELLS),
    destination(
      HONG_KONG_ID,
      "Hong Kong",
      "Hong Kong",
      false,
      plainCells().map((c, index) => (index === 6 ? { ...c, earlyEstimate: true } : c)),
    ),
  ],
};

export const HONG_KONG_EARLY = [at(6)];

/** AC4: the rows depend on `local`, as the API's do. */
export function localYear(local: boolean): YearResponse {
  const destinations = [
    destination(CORON_ID, "Coron", "Philippines", true, plainCells()),
    destination(HONG_KONG_ID, "Hong Kong", "Hong Kong", false, plainCells()),
    destination(SIARGAO_ID, "Siargao", "Philippines", true, plainCells()),
    destination(TOKYO_ID, "Tokyo", "Japan", false, plainCells()),
  ];
  return {
    from: FROM,
    months: [...MONTHS],
    destinations: local ? destinations : destinations.filter((d) => !d.isLocal),
  };
}

/** The year fixture the W2 specs answer `/v1/year` with. */
export const yearBody: YearResponse = localYear(false);

export const emptyYear: YearResponse = { from: FROM, months: [...MONTHS], destinations: [] };
