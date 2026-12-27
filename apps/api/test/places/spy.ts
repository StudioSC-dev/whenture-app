import type { Db } from "@whenture/db";
import {
  type LatLng,
  OSM_ATTRIBUTION,
  type PlaceCandidate,
  type PlaceDetails,
  type Places,
} from "@whenture/ports";
import { FakePlaces } from "@whenture/ports/fakes";
import type postgres from "postgres";
import { createPlaceLookupRunner } from "../../src/features/places/runner.ts";
import type { Harness } from "../trips/harness.ts";

/*
 * A places port for the lookup scenarios: FakePlaces over a fixture list the test can extend,
 * recording every call, and able to hold a call open until the test releases it.
 */

export type PortCall =
  | { method: "search"; query: string; near: LatLng | undefined }
  | { method: "details"; id: string };

export class SpyPlaces implements Places {
  readonly calls: PortCall[] = [];
  readonly fixtures: PlaceDetails[];
  readonly fake: FakePlaces;
  #gate: Promise<void> | null = null;
  #release: (() => void) | null = null;
  #entered: (() => void) | null = null;

  constructor(fixtures: PlaceDetails[] = []) {
    this.fixtures = fixtures;
    this.fake = new FakePlaces(this.fixtures);
  }

  /**
   * Holds the next calls open. Returns `entered`, which resolves once a call is waiting, and
   * `release`, which lets every held call continue.
   */
  hold(): { entered: Promise<void>; release: () => void } {
    this.#gate = new Promise<void>((resolve) => {
      this.#release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      this.#entered = resolve;
    });
    return {
      entered,
      release: () => {
        this.#release?.();
        this.#gate = null;
      },
    };
  }

  async #wait(): Promise<void> {
    this.#entered?.();
    if (this.#gate !== null) await this.#gate;
  }

  async search(query: string, near?: LatLng): Promise<PlaceCandidate[]> {
    this.calls.push({ method: "search", query, near });
    await this.#wait();
    return await this.fake.search(query, near);
  }

  async details(id: string): Promise<PlaceDetails | null> {
    this.calls.push({ method: "details", id });
    await this.#wait();
    return await this.fake.details(id);
  }
}

/** One call to `HeldPlaces`, for example `search hachiman`, open until the test settles it. */
export type HeldCall = { what: string; answer(): void; fail(reason?: unknown): void };

/**
 * A places port that holds each call open until the test answers it, so a test can settle calls
 * one by one. After `release`, open and later calls are answered at once. A search finds one place
 * named after its query; details have opening hours.
 */
export class HeldPlaces implements Places {
  readonly calls: HeldCall[] = [];
  /** The most calls that were ever open at the same time. */
  mostOpen = 0;
  #open = 0;
  #released = false;

  release(): void {
    this.#released = true;
    for (const call of this.calls) call.answer();
  }

  async #hold(what: string): Promise<void> {
    this.#open += 1;
    this.mostOpen = Math.max(this.mostOpen, this.#open);
    try {
      await new Promise<void>((resolve, reject) => {
        this.calls.push({ what, answer: resolve, fail: reject });
        if (this.#released) resolve();
      });
    } finally {
      this.#open -= 1;
    }
  }

  async search(query: string): Promise<PlaceCandidate[]> {
    await this.#hold(`search ${query}`);
    return [osmPlace("osm:node/900001", { nameEn: query })];
  }

  async details(id: string): Promise<PlaceDetails | null> {
    await this.#hold(`details ${id}`);
    return osmPlace(id, { openingHours: "Mo-Su 06:00-17:00" });
  }
}

/** What to await around each `db.execute` statement, given its text; a throw replaces its answer. */
export interface Intercept {
  /** Awaited when a transaction has sent its last statement, just before it commits. */
  commit?: () => Promise<void> | void;
  before?: (text: string) => Promise<void> | void;
  after?: (text: string, rows: readonly unknown[]) => Promise<void> | void;
}

/** `db` with `intercept` around each `execute` and before each commit, to hold or fail one. */
export function interceptDb(db: Db, intercept: Intercept): Db {
  return new Proxy(db, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop === "transaction") {
        return (work: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
          Reflect.apply(value, target, [
            async (tx: unknown) => {
              const result = await work(tx);
              await intercept.commit?.();
              return result;
            },
            ...rest,
          ]);
      }
      if (prop !== "execute") return value.bind(target);
      return async (...args: unknown[]) => {
        const chunks = (args[0] as { queryChunks?: unknown } | undefined)?.queryChunks;
        const text = JSON.stringify(chunks ?? "");
        await intercept.before?.(text);
        const rows = (await Reflect.apply(value, target, args)) as readonly unknown[];
        await intercept.after?.(text, rows);
        return rows;
      };
    },
  });
}

export const quietLog = { error: () => undefined, warn: () => undefined };

/** A runner on the harness's API login. */
export function runnerFor(h: Harness, places: Places, now?: () => Date) {
  return createPlaceLookupRunner({
    db: h.db,
    places,
    log: quietLog,
    ...(now === undefined ? {} : { now }),
  });
}

/** A details fixture for a fresh OpenStreetMap reference. */
export function osmPlace(id: string, fields: Partial<PlaceDetails> = {}): PlaceDetails {
  return {
    id,
    nameEn: "Test place",
    lat: 35.7147651,
    lng: 139.7966553,
    category: "tourism",
    type: "attraction",
    source: "osm",
    attribution: OSM_ATTRIBUTION,
    ...fields,
  };
}

/** Clears every lookup row, so a test sees only its own. */
export async function clearLookups(owner: postgres.Sql): Promise<void> {
  await owner`DELETE FROM app.place_lookup`;
}

export type LookupRow = {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  error: string | null;
  results: unknown;
  provider_ref: string | null;
  place_id: string | null;
};

export async function lookupRows(owner: postgres.Sql): Promise<LookupRow[]> {
  return await owner<LookupRow[]>`
    SELECT id, kind, status, attempts, error, results, provider_ref, place_id
      FROM app.place_lookup ORDER BY created_at, id`;
}
