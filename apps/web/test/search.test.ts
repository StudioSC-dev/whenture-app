import { describe, expect, test } from "vitest";
import { MonthInputError, parseMonthQuery } from "../src/month-contract.ts";
import { parseRawSearch, stringifyRawSearch } from "../src/search.ts";

describe("search params stay raw strings", () => {
  test("a quoted origin reaches validation quoted and is rejected", () => {
    const search = parseRawSearch("?month=2027-02&origin=%22MNL%22&cabin=economy");
    expect(search.origin).toBe('"MNL"');
    expect(() => parseMonthQuery(search)).toThrow(MonthInputError);
  });

  test("numbers, booleans and null-like values are not decoded", () => {
    expect(parseRawSearch("?a=1&b=true&c=null")).toEqual({ a: "1", b: "true", c: "null" });
  });

  test("a repeated key is rejected by validation", () => {
    const search = parseRawSearch("?month=2027-02&origin=MNL&origin=HND&cabin=economy");
    expect(() => parseMonthQuery(search)).toThrow(MonthInputError);
  });

  test("a valid query round-trips", () => {
    const query = { month: "2027-02", origin: "MNL", cabin: "economy" };
    expect(parseRawSearch(stringifyRawSearch(query))).toEqual(query);
    expect(parseMonthQuery(parseRawSearch("?month=2027-02&origin=MNL&cabin=economy"))).toEqual(
      query,
    );
    expect(stringifyRawSearch({})).toBe("");
  });

  test("keys that exist on Object.prototype stay plain string values and round-trip", () => {
    const text = "?__proto__=a&constructor=b&toString=c&hasOwnProperty=d";
    const search = parseRawSearch(text);
    expect(Object.getPrototypeOf(search)).toBeNull();
    expect(Object.keys(search).sort()).toEqual([
      "__proto__",
      "constructor",
      "hasOwnProperty",
      "toString",
    ]);
    expect(Reflect.get(search, "__proto__")).toBe("a");
    expect(Reflect.get(search, "constructor")).toBe("b");
    expect(Reflect.get(search, "toString")).toBe("c");
    expect(parseRawSearch(stringifyRawSearch(search))).toEqual(search);
    expect(stringifyRawSearch(search)).toBe(text);
    // A missing key does not pick up an inherited function.
    expect(parseRawSearch("?month=2027-02").constructor).toBeUndefined();
  });
});
