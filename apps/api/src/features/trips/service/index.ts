/*
 * The trip change service: the only write path to trip data. Callers open the transaction and
 * pass it in; the service never opens, commits or rolls back one itself.
 */
export { applyTripChanges, CHANGE_ACTIONS } from "./apply-changes.ts";
export { storedBookingDetails } from "./booking-details.ts";
export { coveringCity } from "./cities.ts";
export { createTrip, DEFAULT_DISPLAY_NAME } from "./create-trip.ts";
export { addBookingFile, checkCanAddFiles, noSuchFile } from "./files.ts";
export type { StopPlaceSnapshot } from "./places.ts";
export type { RemovedFile, ServiceContext, Tx } from "./shared.ts";
