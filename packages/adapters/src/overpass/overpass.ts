import { OSM_ATTRIBUTION, type PlaceDetails, type Places, PlacesError } from "@whenture/ports";
import { z } from "zod";
import { getJson, namesFromTags, parseOsmConfig, throwIfAborted } from "../osm-shared/osm-http.ts";
import { createRateLimiter, type RateLimiter } from "../osm-shared/rate-limit.ts";
import { TtlCache } from "../osm-shared/ttl-cache.ts";

export const OVERPASS_DEFAULTS = Object.freeze({
  baseUrl: "https://overpass-api.de/api/interpreter",
  cacheTtlMs: 24 * 60 * 60 * 1000,
});

/** Same pace as Nominatim; one limiter is shared by every instance in the process. */
const processLimiter = createRateLimiter(1000);

export interface OverpassOptions {
  readonly config?: unknown;
  readonly fetch?: typeof fetch;
  readonly rateLimiter?: RateLimiter;
  readonly now?: () => number;
}

const ID_PATTERN = /^osm:(node|way|relation)\/([1-9][0-9]*)$/;

/** Tag keys that name the kind of place, in priority order. The key is the category. */
const CATEGORY_KEYS = [
  "tourism",
  "historic",
  "amenity",
  "leisure",
  "railway",
  "public_transport",
  "shop",
  "natural",
  "building",
] as const;

/** Overpass reports a timeout or memory failure as a 200 with an empty list and a remark. */
const RUNTIME_ERROR = /runtime (?:error|remark)|timed out|out of memory/i;

const responseSchema = z.object({
  remark: z.string().optional(),
  elements: z.array(
    z.object({
      type: z.enum(["node", "way", "relation"]),
      id: z.number().int(),
      lat: z.number().optional(),
      lon: z.number().optional(),
      center: z.object({ lat: z.number(), lon: z.number() }).optional(),
      tags: z.record(z.string(), z.string()).optional(),
    }),
  ),
});

/**
 * Overpass as the details half of `Places`. Looks up one object by type and number. The
 * `opening_hours` tag is passed through as the raw string and never parsed.
 */
export class OverpassPlaces implements Pick<Places, "details"> {
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #limiter: RateLimiter;
  readonly #cache: TtlCache<PlaceDetails>;

  constructor(options: OverpassOptions = {}) {
    const config = parseOsmConfig("Overpass", OVERPASS_DEFAULTS, options.config);
    this.#baseUrl = config.baseUrl;
    this.#fetch = options.fetch ?? fetch;
    this.#limiter = options.rateLimiter ?? processLimiter;
    this.#cache = new TtlCache(config.cacheTtlMs, options.now);
  }

  async details(id: string, signal?: AbortSignal): Promise<PlaceDetails | null> {
    const match = ID_PATTERN.exec(id);
    if (!match) throw new PlacesError("bad_request", "malformed place id");
    const [, type, number] = match as unknown as [string, string, string];
    const canonical = `osm:${type}/${number}`;

    const cached = this.#cache.get(canonical);
    if (cached) return cached;

    const query = `[out:json][timeout:25];${type}(${number});out tags center;`;
    const body = await getJson(
      { fetch: this.#fetch, limiter: this.#limiter },
      `${this.#baseUrl}?data=${encodeURIComponent(query)}`,
      signal,
    );
    const parsed = responseSchema.safeParse(body);
    if (!parsed.success) throw new PlacesError("unavailable", "malformed response");

    if (parsed.data.remark && RUNTIME_ERROR.test(parsed.data.remark)) {
      throw new PlacesError("unavailable", "overpass runtime error");
    }
    const { elements } = parsed.data;
    if (elements.length === 0) return null;
    const element = elements[0];
    if (
      elements.length !== 1 ||
      !element ||
      element.type !== type ||
      String(element.id) !== number
    ) {
      throw new PlacesError("unavailable", "response does not match the requested object");
    }

    const lat = element.lat ?? element.center?.lat;
    const lng = element.lon ?? element.center?.lon;
    if (lat === undefined || lng === undefined) {
      throw new PlacesError("unavailable", "object has no coordinates");
    }
    const tags = element.tags ?? {};
    const categoryKey = CATEGORY_KEYS.find((key) => tags[key] !== undefined);
    const website = tags.website ?? tags["contact:website"];
    const phone = tags.phone ?? tags["contact:phone"];

    const details: PlaceDetails = {
      id: canonical,
      ...namesFromTags(tags, tags.name),
      lat,
      lng,
      category: categoryKey ?? "unknown",
      type: categoryKey ? (tags[categoryKey] as string) : "unknown",
      source: "osm",
      attribution: OSM_ATTRIBUTION,
      ...(tags.opening_hours ? { openingHours: tags.opening_hours } : {}),
      ...(website ? { website } : {}),
      ...(phone ? { phone } : {}),
    };
    // An aborted call, even one whose fetch ignored the signal, must not fill the cache.
    throwIfAborted(signal);
    this.#cache.set(canonical, details);
    return details;
  }
}
