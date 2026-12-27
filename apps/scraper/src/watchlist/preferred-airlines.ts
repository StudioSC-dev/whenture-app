/**
 * The "preferred" fare filter: full-service carriers from the profile. Config for the scraper,
 * never hard-coded in a parser. IATA codes.
 */
export const PREFERRED_AIRLINES = [
  { code: "PR", name: "Philippine Airlines" },
  { code: "CX", name: "Cathay Pacific" },
  { code: "SQ", name: "Singapore Airlines" },
  { code: "JX", name: "Starlux" },
  { code: "JL", name: "Japan Airlines" },
  { code: "NH", name: "ANA" },
] as const;

export type PreferredAirlineCode = (typeof PREFERRED_AIRLINES)[number]["code"];

export const PREFERRED_AIRLINE_CODES: readonly PreferredAirlineCode[] = PREFERRED_AIRLINES.map(
  (a) => a.code,
);
