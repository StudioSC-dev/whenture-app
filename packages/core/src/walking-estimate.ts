/**
 * Walking estimate: the MVP's only travel-time source (owner choice O4, option A). Pure, no I/O,
 * so the iPhone and the PWA compute the same numbers offline. The Swift port must follow this
 * formula and these constants exactly.
 *
 * 1. Great-circle distance by the haversine formula, Earth radius 6,371,000 m, inputs in degrees:
 *      a = sin^2(dLat / 2) + cos(lat1) * cos(lat2) * sin^2(dLng / 2)
 *      d = 2 * R * asin(sqrt(a))
 * 2. meters = d * detourFactor            (default 1.3; this is the unrounded distance returned)
 * 3. minutes = ceil(meters / (speedKmh * 1000 / 60))   (default 4.5 km/h, so 75 m a minute)
 *
 * Two identical points give 0 meters and 0 minutes. Results are an estimate, never a timetable.
 */

export const EARTH_RADIUS_METERS = 6_371_000;
export const DEFAULT_DETOUR_FACTOR = 1.3;
export const DEFAULT_WALKING_SPEED_KMH = 4.5;

export interface Point {
  readonly lat: number;
  readonly lng: number;
}

export interface WalkingEstimateOptions {
  readonly detourFactor?: number;
  readonly speedKmh?: number;
}

export interface WalkingEstimate {
  /** Detour-adjusted distance, before rounding. */
  readonly meters: number;
  /** Whole minutes, rounded up. */
  readonly minutes: number;
}

const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;

/** Great-circle distance in meters. */
export function haversineMeters(from: Point, to: Point): number {
  const dLat = toRadians(to.lat - from.lat);
  const dLng = toRadians(to.lng - from.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(from.lat)) * Math.cos(toRadians(to.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function walkingEstimate(
  from: Point,
  to: Point,
  options: WalkingEstimateOptions = {},
): WalkingEstimate {
  const detourFactor = options.detourFactor ?? DEFAULT_DETOUR_FACTOR;
  const speedKmh = options.speedKmh ?? DEFAULT_WALKING_SPEED_KMH;
  if (!Number.isFinite(detourFactor) || detourFactor <= 0) {
    throw new RangeError("detourFactor must be a positive number");
  }
  if (!Number.isFinite(speedKmh) || speedKmh <= 0) {
    throw new RangeError("speedKmh must be a positive number");
  }
  const meters = haversineMeters(from, to) * detourFactor;
  const minutes = Math.ceil(meters / ((speedKmh * 1000) / 60));
  return { meters, minutes };
}
