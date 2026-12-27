import type { CreateTripRequest, TripChange } from "@whenture/contracts";

/**
 * One importable file format. `parse` turns the file into a `createTrip` input and the trip
 * changes that fill it; the import applies them through the trip change service.
 */
export interface TripImportSource {
  parse(file: Uint8Array): { trip: CreateTripRequest; changes: TripChange[] };
}

/** The registered import sources by name. Empty for now; E6 adds its own module and one entry. */
export const IMPORT_SOURCES: ReadonlyMap<string, TripImportSource> = new Map();
