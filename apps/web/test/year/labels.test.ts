import { describe, expect, test } from "vitest";
import { YEAR_LINK_CABIN, YEAR_LINK_ORIGIN } from "../../src/routes/year/constants.ts";
import type { YearResponse } from "../../src/routes/year/year-api.ts";
import { cellLabel, gridRows, headerMonth, shortMonth } from "../../src/routes/year/year-grid.ts";

const ID = "0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e01";
const MONTHS = [
  "2026-11",
  "2026-12",
  "2027-01",
  "2027-02",
  "2027-03",
  "2027-04",
  "2027-05",
  "2027-06",
  "2027-07",
  "2027-08",
  "2027-09",
  "2027-10",
];

describe("year cells link to their month", () => {
  test("the label builder covers every score, with and without an early estimate", () => {
    const cases = [
      ["good", false, "Tokyo, February 2027: Good time to go"],
      ["good", true, "Tokyo, February 2027: Good time to go, early estimate"],
      ["ok", false, "Tokyo, February 2027: Okay, mixed"],
      ["ok", true, "Tokyo, February 2027: Okay, mixed, early estimate"],
      ["avoid", false, "Tokyo, February 2027: Avoid: crowds or price"],
      ["avoid", true, "Tokyo, February 2027: Avoid: crowds or price, early estimate"],
      [null, false, "Tokyo, February 2027: No estimate yet"],
      [null, true, "Tokyo, February 2027: No estimate yet, early estimate"],
    ] as const;
    for (const [score, early, expected] of cases) {
      expect(cellLabel("Tokyo", "2027-02", score, early)).toBe(expected);
    }
  });

  test("month names: the column header, the Today label and the long form", () => {
    expect(headerMonth("2027-01")).toBe("JAN");
    expect(headerMonth("2026-12")).toBe("DEC");
    expect(shortMonth("2026-11")).toBe("Nov");
    expect(cellLabel("Hong Kong", "2026-12", "ok", false)).toBe(
      "Hong Kong, December 2026: Okay, mixed",
    );
    expect(() => headerMonth("2027-13")).toThrow();
  });

  test("a missing response cell uses its column's month and No estimate yet, with no early suffix", () => {
    const response: YearResponse = {
      from: "2026-11",
      months: MONTHS,
      destinations: [
        {
          id: ID,
          name: "Tokyo",
          country: "Japan",
          isLocal: false,
          // Out of column order, and 2027-01 missing.
          months: MONTHS.filter((month) => month !== "2027-01")
            .reverse()
            .map((month) => ({ month, score: "good", earlyEstimate: true, reasons: [] })),
        },
      ],
    };
    const [row] = gridRows(response);
    expect(row?.cells.map((cell) => cell.month)).toEqual(MONTHS);
    const missing = row?.cells[2];
    expect(missing).toEqual({
      month: "2027-01",
      score: null,
      earlyEstimate: false,
      missing: true,
      label: "Tokyo, January 2027: No estimate yet",
    });
    expect(row?.cells[3]?.label).toBe("Tokyo, February 2027: Good time to go, early estimate");
  });

  test("links use the constant origin and cabin", () => {
    expect([YEAR_LINK_ORIGIN, YEAR_LINK_CABIN]).toEqual(["MNL", "economy"]);
  });
});
