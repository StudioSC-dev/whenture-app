/**
 * Directions deep links for the two map apps. Public URL formats only, no key and no account
 * parameter. Each endpoint is plain `<lat>,<lng>`: neither public format documents a way to
 * label a coordinate endpoint, so names never go into the URL (the itinerary UI shows them).
 */

export type LinkMode = "walking" | "transit" | "driving";

export interface LinkEndpoint {
  readonly lat: number;
  readonly lng: number;
  /** Accepted so callers can pass a place straight in; never put into the URL. */
  readonly name?: string | undefined;
}

function endpointValue(point: LinkEndpoint): string {
  return `${point.lat},${point.lng}`;
}

const GOOGLE_MODE: Record<LinkMode, string> = {
  walking: "walking",
  transit: "transit",
  driving: "driving",
};

const APPLE_MODE: Record<LinkMode, string> = { walking: "w", transit: "r", driving: "d" };

/** `https://www.google.com/maps/dir/?api=1&origin=..&destination=..&travelmode=..` */
export function googleMapsDirectionsUrl(
  from: LinkEndpoint,
  to: LinkEndpoint,
  mode: LinkMode,
): string {
  const params = new URLSearchParams({
    api: "1",
    origin: endpointValue(from),
    destination: endpointValue(to),
    travelmode: GOOGLE_MODE[mode],
  });
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

/** `https://maps.apple.com/?saddr=..&daddr=..&dirflg=..` */
export function appleMapsDirectionsUrl(
  from: LinkEndpoint,
  to: LinkEndpoint,
  mode: LinkMode,
): string {
  const params = new URLSearchParams({
    saddr: endpointValue(from),
    daddr: endpointValue(to),
    dirflg: APPLE_MODE[mode],
  });
  return `https://maps.apple.com/?${params.toString()}`;
}
