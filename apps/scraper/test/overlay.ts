/**
 * Whether the tests run on a tree that adds the private price source client (sources/extra.ts).
 * That tree's test command sets WHENTURE_OVERLAY=1; unset, the tests expect the public tree. The
 * flag is independent of the registry, so a tree with the wrong sources fails instead of skipping.
 */
export const OVERLAY = process.env.WHENTURE_OVERLAY === "1";

/** The sources the registry must hold, in order, for this tree. */
export const EXPECTED_SOURCES: readonly string[] = OVERLAY ? ["stub", "google_flights"] : ["stub"];

/** The capture command names the CLI must accept for this tree. */
export const EXPECTED_CAPTURE_NAMES: readonly string[] = OVERLAY ? ["google-flights"] : [];
