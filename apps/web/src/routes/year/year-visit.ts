/** The year route's loader deps: the validated filter plus the navigation it belongs to. */
export interface YearDeps {
  local: boolean | undefined;
  visit: number;
}

const visits = new WeakMap<object, number>();
let lastVisit = 0;

/**
 * A number for each navigation. The history gives every push or pop a new location object and
 * keeps that object while the entry is current, so one navigation always maps to one number and the
 * next navigation (to the same URL, or to one that only adds ignored keys) to a new one. Putting it
 * in the loader deps gives every navigation its own match: its own pending state and its own
 * request, never one an earlier navigation started.
 */
export function visitOf(location: object): number {
  let visit = visits.get(location);
  if (visit === undefined) {
    lastVisit += 1;
    visit = lastVisit;
    visits.set(location, visit);
  }
  return visit;
}
