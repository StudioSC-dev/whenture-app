import type { Cabin } from "@whenture/contracts";

/**
 * `/v1/year` returns neither an origin nor a cabin, so every year cell links to the month view for
 * this origin and cabin. Picking them is out of scope for the year view.
 */
export const YEAR_LINK_ORIGIN = "MNL";
export const YEAR_LINK_CABIN: Cabin = "economy";
