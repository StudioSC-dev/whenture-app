import { describe, expect, test } from "vitest";
import { visitOf } from "../../src/routes/year/year-visit.ts";

describe("year route requests the year once", () => {
  test("one number per navigation: stable while it is current, new for the next one", () => {
    const first = { href: "/" };
    const second = { href: "/" };
    const visit = visitOf(first);
    expect(visitOf(first)).toBe(visit);
    expect(visitOf(second)).not.toBe(visit);
    expect(visitOf(second)).toBe(visitOf(second));
  });
});
