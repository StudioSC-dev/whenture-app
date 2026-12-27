import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";
import {
  MonthPath,
  MonthQuery,
  MonthResponse,
  Problem,
  Quote,
  ReasonsV1,
  YearQuery,
  YearResponse,
} from "../src/index.ts";

const id = "0192f3a4-7b1c-7d2e-9a3b-4c5d6e7f8a9b";
const quote = {
  priceMinor: 1250000,
  currency: "PHP",
  nights: 7,
  observedAt: "2026-11-16T03:00:00Z",
};
const months = Array.from({ length: 12 }, (_, i) => `2027-${String(i + 1).padStart(2, "0")}`);
const cell = {
  month: "2027-01",
  score: "good",
  earlyEstimate: false,
  reasons: [{ text: "Cheap", kind: "price" }],
};
const year = {
  from: "2027-01",
  months,
  destinations: [{ id, name: "Tokyo", country: "JP", isLocal: false, months: [cell] }],
};
const month = {
  destinationId: id,
  origin: "MNL",
  month: "2027-02",
  cabin: "economy",
  days: [{ date: "2027-02-01", preferred: quote, cheapest: null }],
};
const problem = { type: "about:blank", title: "Not found", status: 404, code: "not_found" };

type Case = { name: string; schema: ZodType; valid: unknown; invalid: Record<string, unknown> };

const cases: Case[] = [
  {
    name: "YearResponse",
    schema: YearResponse,
    valid: year,
    invalid: {
      "missing from": { months, destinations: [] },
      "wrong field type": { ...year, destinations: "none" },
      "invalid score": {
        ...year,
        destinations: [{ ...year.destinations[0], months: [{ ...cell, score: "great" }] }],
      },
      "invalid reason kind": {
        ...year,
        destinations: [
          {
            ...year.destinations[0],
            months: [{ ...cell, reasons: [{ text: "x", kind: "mood" }] }],
          },
        ],
      },
      "malformed from": { ...year, from: "2027-13" },
      "months length 11": { ...year, months: months.slice(0, 11) },
      "months length 13": { ...year, months: [...months, "2028-01"] },
    },
  },
  {
    name: "MonthResponse",
    schema: MonthResponse,
    valid: month,
    invalid: {
      "missing cabin": { ...month, cabin: undefined },
      "wrong field type": { ...month, days: {} },
      "malformed date": {
        ...month,
        days: [{ date: "2027-02-30", preferred: null, cheapest: null }],
      },
      "malformed date format": {
        ...month,
        days: [{ date: "02/01/2027", preferred: null, cheapest: null }],
      },
      "malformed month": { ...month, month: "2027-2" },
      "invalid cabin": { ...month, cabin: "steerage" },
      "non-uuid destination": { ...month, destinationId: "tokyo" },
    },
  },
  {
    name: "Quote",
    schema: Quote,
    valid: quote,
    invalid: {
      "missing currency": { ...quote, currency: undefined },
      "wrong type nights": { ...quote, nights: "7" },
      "bad observedAt": { ...quote, observedAt: "yesterday" },
    },
  },
  {
    name: "Problem",
    schema: Problem,
    valid: problem,
    invalid: {
      "missing title": { ...problem, title: undefined },
      "wrong type status": { ...problem, status: "404" },
      "invalid code": { ...problem, code: "teapot" },
    },
  },
  {
    name: "ReasonsV1",
    schema: ReasonsV1,
    valid: [{ text: "Rainy season", kind: "weather" }],
    invalid: {
      "missing text": [{ kind: "price" }],
      "wrong type": { text: "x", kind: "price" },
      "invalid kind": [{ text: "x", kind: "vibes" }],
    },
  },
  {
    name: "YearQuery",
    schema: YearQuery,
    valid: { from: "2027-01", local: "true" },
    invalid: {
      "month 2027-13": { from: "2027-13" },
      "malformed from": { from: "2027/01" },
      "bad local": { local: "yes" },
    },
  },
  {
    name: "MonthPath",
    schema: MonthPath,
    valid: { destinationId: id },
    invalid: {
      "missing id": {},
      "non-UUID destinationId": { destinationId: "not-a-uuid" },
      "wrong type": { destinationId: 7 },
    },
  },
  {
    name: "MonthQuery",
    schema: MonthQuery,
    valid: { month: "2027-02", cabin: "economy", origin: "MNL" },
    invalid: {
      "missing origin": { month: "2027-02", cabin: "economy" },
      "month 2027-13": { month: "2027-13", cabin: "economy", origin: "MNL" },
      "cabin steerage": { month: "2027-02", cabin: "steerage", origin: "MNL" },
      "wrong type": { month: 202702, cabin: "economy", origin: "MNL" },
    },
  },
];

describe("exported-schemas-valid-invalid", () => {
  describe.each(cases)("$name", ({ schema, valid, invalid }) => {
    it("parses a valid value", () => {
      expect(schema.safeParse(valid).success).toBe(true);
    });
    it.each(Object.entries(invalid))("rejects %s", (_label, value) => {
      expect(schema.safeParse(value).success).toBe(false);
    });
  });

  it("accepts nullable fields as null and an empty reasons array", () => {
    const emptyCell = { month: "2027-01", score: null, earlyEstimate: false, reasons: [] };
    expect(
      YearResponse.safeParse({
        ...year,
        destinations: [{ ...year.destinations[0], months: [emptyCell] }],
      }).success,
    ).toBe(true);
    expect(Quote.safeParse({ ...quote, nights: null }).success).toBe(true);
    expect(ReasonsV1.safeParse([]).success).toBe(true);
    expect(
      MonthResponse.safeParse({
        ...month,
        days: [{ date: "2027-02-01", preferred: null, cheapest: null }],
      }).success,
    ).toBe(true);
  });

  it("reads the year query local flag as a boolean", () => {
    expect(YearQuery.parse({ local: "true" }).local).toBe(true);
    expect(YearQuery.parse({ local: "false" }).local).toBe(false);
    expect(YearQuery.parse({}).local).toBeUndefined();
  });
});

describe("money-safe-integer-boundaries", () => {
  const withPrice = (priceMinor: unknown) => Quote.safeParse({ ...quote, priceMinor }).success;

  it("accepts integers up to Number.MAX_SAFE_INTEGER", () => {
    expect(withPrice(0)).toBe(true);
    expect(withPrice(Number.MAX_SAFE_INTEGER)).toBe(true);
  });
  it("rejects a float", () => {
    expect(withPrice(12.5)).toBe(false);
  });
  it("rejects a numeric string", () => {
    expect(withPrice("1250000")).toBe(false);
  });
  it("rejects a value above Number.MAX_SAFE_INTEGER", () => {
    expect(withPrice(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(withPrice(2 ** 60)).toBe(false);
  });
  it("rejects non-finite values and bigint", () => {
    expect(withPrice(Number.NaN)).toBe(false);
    expect(withPrice(Number.POSITIVE_INFINITY)).toBe(false);
    expect(withPrice(10n)).toBe(false);
  });
  it("applies to Quote nested inside MonthResponse", () => {
    const bad = {
      ...month,
      days: [{ date: "2027-02-01", preferred: { ...quote, priceMinor: 1.5 }, cheapest: null }],
    };
    expect(MonthResponse.safeParse(bad).success).toBe(false);
  });
});

describe("early-estimate-description", () => {
  it("documents earlyEstimate as history_days < 60", () => {
    const field = YearResponse.shape.destinations.element.shape.months.element.shape.earlyEstimate;
    expect(field.description).toContain("history_days < 60");
  });
});
