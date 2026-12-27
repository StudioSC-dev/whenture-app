/** A point on Earth in decimal degrees (WGS84). */
export interface LatLng {
  readonly lat: number;
  readonly lng: number;
}

/** How a traveler gets from one point to another. */
export type TravelMode = "walking" | "transit" | "driving";
