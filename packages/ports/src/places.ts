import type { LatLng } from "./geo.ts";

/**
 * One search candidate. `id` is stable and opaque to callers; the OpenStreetMap form is
 * `osm:<node|way|relation>/<number>`, for example `osm:way/173154847`.
 */
export interface PlaceCandidate {
  readonly id: string;
  readonly nameJa?: string;
  readonly nameEn?: string;
  readonly lat: number;
  readonly lng: number;
  readonly category: string;
  readonly type: string;
  /** Which provider the data came from. OpenStreetMap implementations set "osm". */
  readonly source: string;
  /** Text to show next to the data; always `OSM_ATTRIBUTION` for OpenStreetMap data. */
  readonly attribution: string;
}

/** A candidate plus what the detail lookup adds. Absent when the object does not tag it. */
export interface PlaceDetails extends PlaceCandidate {
  /** Raw `opening_hours` tag, never parsed. */
  readonly openingHours?: string;
  readonly website?: string;
  readonly phone?: string;
}

export type PlacesErrorReason = "rate_limited" | "unavailable" | "bad_request";

/** The only error a `Places` implementation throws. No vendor error leaks through the port. */
export class PlacesError extends Error {
  readonly reason: PlacesErrorReason;

  constructor(reason: PlacesErrorReason, message?: string) {
    super(message ?? reason);
    this.name = "PlacesError";
    this.reason = reason;
  }
}

/**
 * Place search and details. Search runs on submit only; there is no autocomplete.
 *
 * Both calls take an optional Web `AbortSignal`. Once it aborts, the call stops its I/O and
 * rejects, and whatever it would have produced is discarded: it never reaches a cache.
 */
export interface Places {
  /** At most 10 candidates. `near` biases the order of results and never restricts them. */
  search(query: string, near?: LatLng, signal?: AbortSignal): Promise<PlaceCandidate[]>;
  /** `null` when the place is gone. */
  details(id: string, signal?: AbortSignal): Promise<PlaceDetails | null>;
}

/** Search never returns more than this many candidates. */
export const MAX_SEARCH_RESULTS = 10;
