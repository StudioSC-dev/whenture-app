import { describe, expect, test } from "vitest";
import { outOfTimeOrder, placeAfter } from "../../src/routes/trips/position.ts";

const at = (id: string, fixedStartLocal: string | null = null) => ({ id, fixedStartLocal });

describe("where a new stop goes", () => {
  test("a timed stop goes before the first stop with a later time", () => {
    const day = [at("museum"), at("dinner", "19:30"), at("bar", "21:00")];
    expect(placeAfter(day, "12:00")).toBe("museum");
    expect(placeAfter(day, "20:00")).toBe("dinner");
    expect(placeAfter([at("dinner", "19:30")], "12:00")).toBeNull();
  });

  test("with no later time, or no time of its own, it goes last", () => {
    const day = [at("dinner", "19:30"), at("walk")];
    expect(placeAfter(day, "21:00")).toBe("walk");
    expect(placeAfter(day, "19:30")).toBe("walk");
    expect(placeAfter(day, null)).toBe("walk");
    expect(placeAfter([], null)).toBeNull();
    expect(placeAfter([], "12:00")).toBeNull();
  });

  test("out of order already: it still goes before the first later time, from the top", () => {
    const day = [at("late", "21:00"), at("lunch", "12:00")];
    expect(placeAfter(day, "13:00")).toBeNull();
  });
});

describe("out of time order", () => {
  test("marks a timed stop with a later time anywhere above it", () => {
    const day = [at("a", "09:00"), at("b", "21:00"), at("c"), at("d", "12:00"), at("e", "19:30")];
    expect([...outOfTimeOrder(day)]).toEqual(["d", "e"]);
  });

  test("equal times, untimed stops and an ordered day are fine", () => {
    expect(outOfTimeOrder([at("a", "09:00"), at("b"), at("c", "09:00")]).size).toBe(0);
    expect(outOfTimeOrder([]).size).toBe(0);
  });
});
