import type { Temporal } from "temporal-polyfill";

/** A completed date range. */
export interface Range {
  start: Temporal.PlainDate;
  end: Temporal.PlainDate;
}

/** What a range from React Aria means for the screen: a new departure, or the range itself. */
export type PickResult = { kind: "departure"; date: string } | { kind: "range"; range: Range };

/**
 * Reads a range React Aria reports. React Aria orders the two picks, so while a departure is
 * pending, a start other than that departure means the return was picked before it: that date is a
 * new departure instead (the design's rule), and the same date twice stays a zero-night range. With
 * no departure pending, the range is a completed range React Aria adjusted (an endpoint dragged to
 * another date) and is taken as it is.
 */
export function resolvePick(departure: string | null, picked: Range): PickResult {
  if (departure !== null && picked.start.toString() !== departure) {
    return { kind: "departure", date: picked.start.toString() };
  }
  return { kind: "range", range: picked };
}

/**
 * Whether React Aria's anchor is an endpoint drag of a completed range rather than a departure. A
 * press on an endpoint of a completed range anchors the other endpoint while the pointer drags;
 * that anchor is not a pick. Releasing on another date reports the adjusted range; releasing on the
 * same date ends the drag and leaves that date as a new departure.
 */
export function isEndpointDrag({
  anchor,
  departure,
  range,
  dragging,
}: {
  anchor: string | null;
  departure: string | null;
  range: Range | null;
  dragging: boolean;
}): boolean {
  if (!dragging || anchor === null || departure !== null || range === null) return false;
  return anchor === range.start.toString() || anchor === range.end.toString();
}
