import { test } from "@playwright/test";
import type { TestTraveler } from "../test/helpers/oidc-issuer.ts";
import type { Traveler } from "./helpers.ts";

/*
 * The cloud scenarios' workers and travelers. The harness (test/cloud), the Playwright config and
 * the trip fixtures read them here, and importing this file starts nothing.
 */

export const CLOUD_WORKERS = 2;

/** sign-in.spec.ts and cloud.spec.ts use these two; they never get a trip. */
export const SIGN_IN_TRAVELERS: TestTraveler[] = [
  { subject: "traveler-one", name: "Traveler One", email: "one@example.test" },
  { subject: "traveler-two", name: "Traveler Two", email: "two@example.test" },
];
/** Has an account at the issuer and no row in our database. */
export const STRANGER: TestTraveler = {
  subject: "stranger",
  name: "A Stranger",
  email: "stranger@example.test",
};

export interface TripPair<T> {
  everyday: T;
  fresh: T;
}

/**
 * A pair of trip travelers for each worker, so no scenario sees another worker's trips. Scenarios
 * find the issuer's buttons by part of a name: the closing bracket keeps one name out of another.
 */
export const TRIP_PAIRS: TripPair<TestTraveler>[] = Array.from(
  { length: CLOUD_WORKERS },
  (_, slot) => {
    const made = (kind: string, title: string) => ({
      subject: `trip-${kind}-${slot}`,
      name: `${title} Tripper [${slot}]`,
      email: `trip-${kind}-${slot}@example.test`,
    });
    return { everyday: made("everyday", "Everyday"), fresh: made("fresh", "Fresh") };
  },
);

/**
 * The pair of the running worker. `parallelIndex` stays below the number of workers when a worker
 * is replaced after a failure; `workerIndex` does not.
 */
export function tripTravelers(info: { parallelIndex: number } = test.info()): TripPair<Traveler> {
  const raw = process.env.CLOUD_TRIP_TRAVELERS;
  if (!raw)
    throw new Error("CLOUD_TRIP_TRAVELERS is not set; run these scenarios through test/cloud");
  const pair = (JSON.parse(raw) as TripPair<Traveler>[])[info.parallelIndex];
  if (!pair?.everyday || !pair.fresh)
    throw new Error(`no trip travelers for worker slot ${info.parallelIndex}`);
  return pair;
}
