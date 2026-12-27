/** Cost categories, in display order. */
export const COST_CATEGORIES = [
  "flights",
  "hotels",
  "food",
  "transport",
  "activities",
  "wellness",
  "shopping",
  "fees",
  "other",
] as const;
export type CostCategory = (typeof COST_CATEGORIES)[number];

export type StopKind =
  | "flight"
  | "stay"
  | "food"
  | "coffee"
  | "activity"
  | "run"
  | "hike"
  | "wellness"
  | "shopping"
  | "transit"
  | "sight"
  | "other";

export type CostPhase = "pre_trip" | "in_trip";

const CATEGORY_OF: Readonly<Record<StopKind, CostCategory>> = {
  flight: "flights",
  stay: "hotels",
  food: "food",
  coffee: "food",
  transit: "transport",
  activity: "activities",
  sight: "activities",
  run: "activities",
  hike: "activities",
  wellness: "wellness",
  shopping: "shopping",
  other: "other",
};

/** The cost category a stop's planned price counts under. */
export function costCategoryOf(kind: StopKind): CostCategory {
  return CATEGORY_OF[kind];
}

/** Flights and stays are paid before the trip; everything else during it. */
export function costPhaseOf(kind: StopKind): CostPhase {
  return kind === "flight" || kind === "stay" ? "pre_trip" : "in_trip";
}
