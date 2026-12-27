import { OSM_ATTRIBUTION } from "../attribution.ts";
import type { LatLng } from "../geo.ts";
import {
  MAX_SEARCH_RESULTS,
  type PlaceCandidate,
  type PlaceDetails,
  type Places,
  PlacesError,
  type PlacesErrorReason,
} from "../places.ts";

/** Fixtures for the dev fallback: two Tokyo places with facts from the P1 spike. */
export const PLACE_FIXTURES: readonly PlaceDetails[] = Object.freeze([
  {
    id: "osm:way/173154847",
    nameJa: "浅草寺",
    nameEn: "Senso-ji",
    lat: 35.7147651,
    lng: 139.7966553,
    category: "tourism",
    type: "attraction",
    source: "osm",
    attribution: OSM_ATTRIBUTION,
    openingHours: "Mo-Su 06:00-17:00",
  },
  {
    id: "osm:node/1000000001",
    nameJa: "東京スカイツリー",
    nameEn: "Tokyo Skytree",
    lat: 35.7100627,
    lng: 139.8107004,
    category: "tourism",
    type: "attraction",
    source: "osm",
    attribution: OSM_ATTRIBUTION,
  },
]);

const EARTH_RADIUS_METERS = 6_371_000;

function distanceMeters(a: LatLng, b: LatLng): number {
  const rad = (d: number): number => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** OSM fixtures always carry the one OSM attribution, whatever the caller injected. */
function normalized(details: PlaceDetails): PlaceDetails {
  return details.source === "osm" ? { ...details, attribution: OSM_ATTRIBUTION } : details;
}

function candidateOf(details: PlaceDetails): PlaceCandidate {
  const { openingHours: _hours, website: _website, phone: _phone, ...candidate } = details;
  return candidate;
}

/**
 * In-memory Places for tests and dev. `search` matches the query as a case-insensitive substring
 * of either name (a blank query is `bad_request`). With `near`, matches are sorted nearest first
 * (distant matches stay eligible); the result is capped at 10. `failWith` makes every later
 * call throw the given typed error until it is called with `null`.
 */
export class FakePlaces implements Places {
  readonly #fixtures: readonly PlaceDetails[];
  #failure: PlacesErrorReason | null = null;

  constructor(fixtures: readonly PlaceDetails[] = PLACE_FIXTURES) {
    this.#fixtures = fixtures;
  }

  failWith(reason: PlacesErrorReason | null): void {
    this.#failure = reason;
  }

  async search(query: string, near?: LatLng): Promise<PlaceCandidate[]> {
    this.#throwIfFailing();
    const needle = query.trim().toLowerCase();
    if (needle === "") throw new PlacesError("bad_request", "query is blank");
    const matches = this.#fixtures
      .filter(
        (p) =>
          (p.nameJa?.toLowerCase().includes(needle) ?? false) ||
          (p.nameEn?.toLowerCase().includes(needle) ?? false),
      )
      .map(normalized);
    if (near) matches.sort((x, y) => distanceMeters(near, x) - distanceMeters(near, y));
    return matches.slice(0, MAX_SEARCH_RESULTS).map(candidateOf);
  }

  async details(id: string): Promise<PlaceDetails | null> {
    this.#throwIfFailing();
    const found = this.#fixtures.find((p) => p.id === id);
    return found ? normalized(found) : null;
  }

  #throwIfFailing(): void {
    if (this.#failure) throw new PlacesError(this.#failure);
  }
}
