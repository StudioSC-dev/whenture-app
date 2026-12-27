import type { LatLng, TravelMode } from "./geo.ts";

/**
 * `estimate` is a straight-line guess made on the device; `timed` is a real timetable or
 * routing answer from a future keyed source. Callers must label the two differently.
 */
export type RouteKind = "estimate" | "timed";

export interface RouteResult {
  readonly kind: RouteKind;
  /** Whole minutes. */
  readonly minutes: number;
  readonly meters: number;
}

export type RoutingErrorReason = "unsupported_mode" | "no_route";

export class RoutingError extends Error {
  readonly reason: RoutingErrorReason;

  constructor(reason: RoutingErrorReason, message?: string) {
    super(message ?? reason);
    this.name = "RoutingError";
    this.reason = reason;
  }
}

export interface RouteOptions {
  /** The chosen departure instant, for timed sources. Estimates ignore it. */
  readonly departureAt?: Date;
}

export interface Routing {
  estimate(
    from: LatLng,
    to: LatLng,
    mode: TravelMode,
    options?: RouteOptions,
  ): Promise<RouteResult>;
}
