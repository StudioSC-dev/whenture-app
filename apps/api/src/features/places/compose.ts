import type { Places } from "@whenture/ports";

/**
 * One `Places` from a search half and a details half, so search and details can come from
 * different providers (Nominatim and Overpass under `osm`). Vendor-free: the halves are built in
 * `main.ts`, the only module that imports adapters.
 */
export function composePlaces(
  search: Pick<Places, "search">,
  details: Pick<Places, "details">,
): Places {
  return {
    search: (query, near, signal) => search.search(query, near, signal),
    details: (id, signal) => details.details(id, signal),
  };
}
