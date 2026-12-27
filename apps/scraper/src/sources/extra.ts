import type { ExtraSource } from "./registry.ts";

/**
 * Sources registered next to the stub (sources/registry.ts). Empty in this tree: the price source
 * clients are kept private, so the public scraper runs the stub only.
 */
export const extraSources: readonly ExtraSource[] = [];
