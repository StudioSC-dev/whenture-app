import { describe, expect, it } from "vitest";
import {
  type BudgetCost,
  BudgetOverflowError,
  type BudgetStop,
  budgetFigures,
  estimateLines,
  homeTotal,
} from "../src/budget.ts";
import { costCategoryOf, costPhaseOf } from "../src/cost-categories.ts";

const activity: BudgetStop = {
  id: "a",
  kind: "activity",
  date: "2027-02-18",
  costInput: { amountMinor: 3000, currency: "JPY", basis: "per_person" },
};
const food: BudgetStop = {
  id: "f",
  kind: "food",
  date: "2027-02-18",
  costInput: { amountMinor: 1200, currency: "PHP", basis: "per_group" },
};

describe("working budget", () => {
  it("maps stop kinds to categories and phases", () => {
    expect(costCategoryOf("flight")).toBe("flights");
    expect(costCategoryOf("stay")).toBe("hotels");
    expect(costCategoryOf("coffee")).toBe("food");
    expect(costCategoryOf("transit")).toBe("transport");
    for (const kind of ["activity", "sight", "run", "hike"] as const) {
      expect(costCategoryOf(kind)).toBe("activities");
    }
    expect(costCategoryOf("wellness")).toBe("wellness");
    expect(costCategoryOf("shopping")).toBe("shopping");
    expect(costCategoryOf("other")).toBe("other");
    expect(costPhaseOf("flight")).toBe("pre_trip");
    expect(costPhaseOf("stay")).toBe("pre_trip");
    expect(costPhaseOf("food")).toBe("in_trip");
  });

  it("counts per_person once per member and skips unscheduled or unpriced stops", () => {
    const lines = estimateLines(
      [
        activity,
        food,
        { ...food, id: "u", date: null },
        { ...food, id: "n", costInput: null },
        { ...food, id: "c", costInput: { amountMinor: 5 } },
      ],
      2,
    );
    expect(lines).toEqual([
      {
        key: "stop:a",
        category: "activities",
        phase: "in_trip",
        amountMinor: 6000,
        currency: "JPY",
      },
      { key: "stop:f", category: "food", phase: "in_trip", amountMinor: 1200, currency: "PHP" },
    ]);
  });

  it("replaces estimates with booked or paid actuals and never adds currencies", () => {
    const lines = estimateLines([activity, food], 2);
    const cost = (c: Partial<BudgetCost>): BudgetCost => ({
      estimateKey: null,
      category: "food",
      status: "paid",
      amountMinor: 0,
      currency: "PHP",
      ...c,
    });
    const figures = budgetFigures(
      lines,
      [
        cost({ estimateKey: "stop:f", amountMinor: 1500 }),
        cost({
          estimateKey: "stop:a",
          status: "cancelled",
          amountMinor: 9999,
          category: "activities",
        }),
        cost({ amountMinor: 300, status: "booked_unpaid", category: "shopping" }),
        cost({ amountMinor: 700, status: "refunded", category: "shopping" }),
      ],
      "PHP",
    );
    expect(figures.categories).toEqual([
      {
        category: "food",
        estimate: [{ currency: "PHP", amountMinor: 1200 }],
        actual: [{ currency: "PHP", amountMinor: 1500 }],
        projected: [{ currency: "PHP", amountMinor: 1500 }],
      },
      {
        category: "activities",
        estimate: [{ currency: "JPY", amountMinor: 6000 }],
        actual: [],
        projected: [{ currency: "JPY", amountMinor: 6000 }],
      },
      {
        category: "shopping",
        estimate: [],
        actual: [{ currency: "PHP", amountMinor: 300 }],
        projected: [{ currency: "PHP", amountMinor: 300 }],
      },
    ]);
    expect(figures.projected).toEqual({
      currency: "PHP",
      amountMinor: 1800,
      unconverted: [{ currency: "JPY", amountMinor: 6000 }],
      incomplete: true,
    });
  });

  it("a booking's counting cost replaces the estimate of every stop it covers, and only those", () => {
    const lines = estimateLines([activity, food, { ...food, id: "g" }], 2);
    const booked = (fields: Partial<BudgetCost>) =>
      budgetFigures(
        lines,
        [
          {
            estimateKey: null,
            category: "food",
            status: "booked_unpaid",
            amountMinor: 500,
            currency: "PHP",
            linkedStopIds: ["a", "f"],
            ...fields,
          },
        ],
        "PHP",
      ).projected;
    // Both linked estimates go, the JPY one included; the unlinked 1,200 stays.
    expect(booked({})).toEqual({
      currency: "PHP",
      amountMinor: 1700,
      unconverted: [],
      incomplete: false,
    });
    // A cost that does not count replaces nothing, whatever it is linked to.
    expect(booked({ status: "cancelled" }).amountMinor).toBe(2400);
    expect(booked({ linkedStopIds: [] }).amountMinor).toBe(2900);
    // Replacement by key and by link work side by side.
    expect(booked({ estimateKey: "stop:g" }).amountMinor).toBe(500);
  });

  it("gives a complete home total when every amount is in the home currency", () => {
    expect(homeTotal([{ currency: "PHP", amountMinor: 5 }], "PHP")).toEqual({
      currency: "PHP",
      amountMinor: 5,
      unconverted: [],
      incomplete: false,
    });
  });

  /** The error a call throws, so its class and name can be asserted. */
  function thrownBy(run: () => unknown): unknown {
    try {
      run();
    } catch (error) {
      return error;
    }
    return undefined;
  }

  it("names the overflow error so the API can answer it with 409", () => {
    const error = thrownBy(() =>
      homeTotal(
        [
          { currency: "PHP", amountMinor: Number.MAX_SAFE_INTEGER },
          { currency: "PHP", amountMinor: 1 },
        ],
        "PHP",
      ),
    );
    expect(typeof BudgetOverflowError).toBe("function");
    expect(error).toBeInstanceOf(BudgetOverflowError);
    expect((error as Error).name).toBe("BudgetOverflowError");
  });

  it("refuses sums beyond a safe integer with a BudgetOverflowError", () => {
    expect(() =>
      homeTotal(
        [
          { currency: "PHP", amountMinor: Number.MAX_SAFE_INTEGER },
          { currency: "PHP", amountMinor: 1 },
        ],
        "PHP",
      ),
    ).toThrow(BudgetOverflowError);
    const costs: BudgetCost[] = [
      {
        estimateKey: null,
        category: "food",
        status: "paid",
        amountMinor: 2 ** 52,
        currency: "PHP",
      },
      {
        estimateKey: null,
        category: "food",
        status: "paid",
        amountMinor: 2 ** 52,
        currency: "PHP",
      },
    ];
    expect(() => budgetFigures([], costs, "PHP")).toThrow(BudgetOverflowError);
  });

  it("adds exactly up to the largest safe integer", () => {
    // In floating point, 2^53 - 2 + 1 + 0.5 style sums can round; the sum here is exact.
    const total = homeTotal(
      [
        { currency: "PHP", amountMinor: Number.MAX_SAFE_INTEGER - 3 },
        { currency: "PHP", amountMinor: 1 },
        { currency: "PHP", amountMinor: 2 },
        { currency: "JPY", amountMinor: Number.MAX_SAFE_INTEGER },
      ],
      "PHP",
    );
    expect(total.amountMinor).toBe(Number.MAX_SAFE_INTEGER);
    expect(total.unconverted).toEqual([{ currency: "JPY", amountMinor: Number.MAX_SAFE_INTEGER }]);
  });

  it("multiplies per_person amounts exactly and refuses a product beyond a safe integer", () => {
    const perPerson = (amountMinor: number): BudgetStop => ({
      id: "p",
      kind: "activity",
      date: "2027-02-18",
      costInput: { amountMinor, currency: "PHP", basis: "per_person" },
    });
    expect(estimateLines([perPerson(1_000_000_000_000)], 9007)[0]?.amountMinor).toBe(
      9_007_000_000_000_000,
    );
    expect(() => estimateLines([perPerson(1_000_000_000_000)], 9008)).toThrow(BudgetOverflowError);
    expect(() => estimateLines([perPerson(Number.MAX_SAFE_INTEGER)], 2)).toThrow(
      BudgetOverflowError,
    );
  });
});
