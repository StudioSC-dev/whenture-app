import {
  type LatLng,
  MAX_SEARCH_RESULTS,
  OSM_ATTRIBUTION,
  type PlaceCandidate,
  type Places,
  PlacesError,
} from "@whenture/ports";
import { z } from "zod";
import { getJson, namesFromTags, parseOsmConfig, throwIfAborted } from "../osm-shared/osm-http.ts";
import { createRateLimiter, type RateLimiter } from "../osm-shared/rate-limit.ts";
import { TtlCache } from "../osm-shared/ttl-cache.ts";

export const NOMINATIM_DEFAULTS = Object.freeze({
  baseUrl: "https://nominatim.openstreetmap.org",
  cacheTtlMs: 24 * 60 * 60 * 1000,
});

/** Half-width in degrees of the viewbox that biases results around `near` (about 22 km). */
export const NEAR_BIAS_DEGREES = 0.2;

/** Public Nominatim allows 1 request a second; one limiter is shared by every instance. */
const processLimiter = createRateLimiter(1000);

export interface NominatimOptions {
  readonly config?: unknown;
  readonly fetch?: typeof fetch;
  readonly rateLimiter?: RateLimiter;
  readonly now?: () => number;
}

const DECIMAL = /^-?\d+(?:\.\d+)?$/;
const envelopeSchema = z.array(z.unknown());

/** Rows Nominatim derives (a postcode, say) carry no OSM object; they cannot get a stable id. */
const rowSchema = z.object({
  osm_type: z.enum(["node", "way", "relation"]),
  osm_id: z.number().int().positive(),
  lat: z.string().regex(DECIMAL),
  lon: z.string().regex(DECIMAL),
  category: z.string(),
  type: z.string(),
  name: z.string().optional(),
  namedetails: z.record(z.string(), z.string()).optional(),
});

function normalizeQuery(query: string): string {
  return query.trim().replace(/\s+/g, " ");
}

/**
 * Nominatim as the search half of `Places`. Search runs on submit only: there is no
 * autocomplete, no per-keystroke entry point and no debounce, because the public service
 * forbids it. Callers search once, when the traveler submits.
 */
export class NominatimPlaces implements Pick<Places, "search"> {
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #limiter: RateLimiter;
  readonly #cache: TtlCache<PlaceCandidate[]>;

  constructor(options: NominatimOptions = {}) {
    const config = parseOsmConfig("Nominatim", NOMINATIM_DEFAULTS, options.config);
    this.#baseUrl = config.baseUrl;
    this.#fetch = options.fetch ?? fetch;
    this.#limiter = options.rateLimiter ?? processLimiter;
    this.#cache = new TtlCache(config.cacheTtlMs, options.now);
  }

  async search(query: string, near?: LatLng, signal?: AbortSignal): Promise<PlaceCandidate[]> {
    const q = normalizeQuery(query);
    if (q === "") throw new PlacesError("bad_request", "query is blank");
    if (
      near &&
      !(
        Number.isFinite(near.lat) &&
        Number.isFinite(near.lng) &&
        Math.abs(near.lat) <= 90 &&
        Math.abs(near.lng) <= 180
      )
    ) {
      throw new PlacesError("bad_request", "near is not a valid coordinate");
    }

    const key = `${q}|${near ? `${near.lat},${near.lng}` : ""}`;
    const cached = this.#cache.get(key);
    if (cached) return cached;

    const params = new URLSearchParams({
      q,
      format: "jsonv2",
      limit: String(MAX_SEARCH_RESULTS),
      namedetails: "1",
    });
    if (near) {
      const d = NEAR_BIAS_DEGREES;
      // viewbox is left,top,right,bottom; bounded=0 keeps it a bias and never a filter.
      params.set("viewbox", [near.lng - d, near.lat + d, near.lng + d, near.lat - d].join(","));
      params.set("bounded", "0");
    }

    const body = await getJson(
      { fetch: this.#fetch, limiter: this.#limiter },
      `${this.#baseUrl}/search?${params.toString()}`,
      signal,
    );
    const envelope = envelopeSchema.safeParse(body);
    if (!envelope.success) throw new PlacesError("unavailable", "malformed response");

    const results: PlaceCandidate[] = [];
    for (const raw of envelope.data) {
      const hasObject =
        typeof raw === "object" && raw !== null && ("osm_type" in raw || "osm_id" in raw);
      if (typeof raw === "object" && raw !== null && !hasObject) continue; // derived row
      const row = rowSchema.safeParse(raw);
      if (!row.success) throw new PlacesError("unavailable", "malformed result row");
      const item = row.data;
      const lat = Number(item.lat);
      const lng = Number(item.lon);
      if (Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        throw new PlacesError("unavailable", "coordinates out of range");
      }
      results.push({
        id: `osm:${item.osm_type}/${item.osm_id}`,
        ...namesFromTags(item.namedetails, item.name),
        lat,
        lng,
        category: item.category,
        type: item.type,
        source: "osm",
        attribution: OSM_ATTRIBUTION,
      });
    }
    results.splice(MAX_SEARCH_RESULTS);
    // An aborted call, even one whose fetch ignored the signal, must not fill the cache.
    throwIfAborted(signal);
    this.#cache.set(key, results);
    return results;
  }
}
