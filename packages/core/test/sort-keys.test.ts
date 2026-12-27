import { describe, expect, it } from "vitest";
import { compareSortKeys, sortKeyBetween } from "../src/sort-keys.ts";

describe("sort keys", () => {
  it("sortKeyBetween keeps order", () => {
    const anchor = sortKeyBetween(null, null);
    const keys = [anchor];
    let next: string | null = null;
    for (let i = 0; i < 1000; i++) {
      // Each new key goes directly after the same anchor, so before the previous new key.
      const key = sortKeyBetween(anchor, next);
      expect(anchor < key).toBe(true);
      if (next !== null) expect(key < next).toBe(true);
      keys.push(key);
      next = key;
    }
    const ordered = [anchor, ...keys.slice(1).reverse()];
    expect([...keys].sort(compareSortKeys)).toEqual(ordered);
    expect(new Set(keys).size).toBe(1001);
    for (const key of keys) expect(key).toMatch(/^[0-9a-z]*[1-9a-z]$/);
  });

  it("appends, prepends and fits between neighbours", () => {
    const first = sortKeyBetween(null, null);
    const last = sortKeyBetween(first, null);
    const before = sortKeyBetween(null, first);
    const mid = sortKeyBetween(first, last);
    expect([last, mid, before, first].sort(compareSortKeys)).toEqual([before, first, mid, last]);
    // Many keys at the front and the back stay ordered too.
    let low = before;
    let high = last;
    for (let i = 0; i < 200; i++) {
      const lower = sortKeyBetween(null, low);
      const higher = sortKeyBetween(high, null);
      expect(lower < low && high < higher).toBe(true);
      low = lower;
      high = higher;
    }
  });

  it("works with seeded keys that end in zero", () => {
    expect("0010" < sortKeyBetween("0010", "0011")).toBe(true);
    expect(sortKeyBetween("0010", "0011") < "0011").toBe(true);
    expect(sortKeyBetween(null, "0001") < "0001").toBe(true);
  });

  it("refuses bad input", () => {
    expect(() => sortKeyBetween("b", "a")).toThrow();
    expect(() => sortKeyBetween("a", "a")).toThrow();
    expect(() => sortKeyBetween("A", null)).toThrow();
    expect(() => sortKeyBetween(null, "0")).toThrow();
    expect(() => sortKeyBetween("1", "10")).toThrow();
  });
});
