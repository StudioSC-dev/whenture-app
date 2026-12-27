import type { Icon } from "@phosphor-icons/react";
import type { ComponentType } from "react";
import { cloudPlaces } from "./places-cloud.tsx";
import { homePlaces } from "./places-home.tsx";

/** A place: its name, its own address and icon, and every route id that marks it current. */
export interface Place {
  name: string;
  to: "/" | "/when" | "/you";
  icon: Icon;
  routeIds: readonly string[];
}

/** A build's places, in order; the top bar's New trip when the build has one. */
export interface PlaceSet {
  /** Set as `data-places` on each places nav, so the bundle gate finds which set a build holds. */
  marker: string;
  places: readonly Place[];
  NewTrip: ComponentType | null;
}

/**
 * The places of this build. Neither module does anything when it loads, so each bundle drops the
 * other's, as the router does with the routes.
 */
export const places: PlaceSet = __WHENTURE_PROFILE__ === "cloud" ? cloudPlaces : homePlaces;
