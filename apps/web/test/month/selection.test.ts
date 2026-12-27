import { Temporal } from "temporal-polyfill";
import { describe, expect, test } from "vitest";
import { isEndpointDrag, type Range, resolvePick } from "../../src/routes/month/selection.ts";

function range(start: string, end: string): Range {
  return { start: Temporal.PlainDate.from(start), end: Temporal.PlainDate.from(end) };
}

describe("a range from React Aria", () => {
  test("a return before a pending departure is a new departure", () => {
    expect(resolvePick("2027-02-24", range("2027-02-03", "2027-02-24"))).toEqual({
      kind: "departure",
      date: "2027-02-03",
    });
  });

  test("a return after a pending departure completes the range", () => {
    const picked = range("2027-02-03", "2027-02-13");
    expect(resolvePick("2027-02-03", picked)).toEqual({ kind: "range", range: picked });
  });

  test("the same date twice is a zero-night range", () => {
    const picked = range("2027-02-03", "2027-02-03");
    expect(resolvePick("2027-02-03", picked)).toEqual({ kind: "range", range: picked });
  });

  test("with no departure pending, an adjusted range is the new range", () => {
    // Feb 17 to 27, its departure dragged to Feb 16; and its return dragged to Feb 20.
    const earlier = range("2027-02-16", "2027-02-27");
    expect(resolvePick(null, earlier)).toEqual({ kind: "range", range: earlier });
    const shorter = range("2027-02-17", "2027-02-20");
    expect(resolvePick(null, shorter)).toEqual({ kind: "range", range: shorter });
  });
});

describe("an endpoint drag of a completed range is not a departure", () => {
  const complete = range("2027-02-17", "2027-02-27");

  test("the other endpoint anchored during a drag is an edit", () => {
    for (const anchor of ["2027-02-27", "2027-02-17"]) {
      expect(isEndpointDrag({ anchor, departure: null, range: complete, dragging: true })).toBe(
        true,
      );
    }
  });

  test("an anchor is a departure once the drag ends", () => {
    expect(
      isEndpointDrag({ anchor: "2027-02-17", departure: null, range: complete, dragging: false }),
    ).toBe(false);
  });

  test("a drag from another date starts a new departure", () => {
    expect(
      isEndpointDrag({ anchor: "2027-02-10", departure: null, range: complete, dragging: true }),
    ).toBe(false);
  });

  test("no completed range, or a departure already pending, is never an edit", () => {
    expect(
      isEndpointDrag({ anchor: "2027-02-17", departure: null, range: null, dragging: true }),
    ).toBe(false);
    expect(
      isEndpointDrag({
        anchor: "2027-02-27",
        departure: "2027-02-27",
        range: complete,
        dragging: true,
      }),
    ).toBe(false);
    expect(isEndpointDrag({ anchor: null, departure: null, range: complete, dragging: true })).toBe(
      false,
    );
  });
});
