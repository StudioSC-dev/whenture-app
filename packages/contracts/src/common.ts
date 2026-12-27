import { z } from "zod";

/** Calendar month, `YYYY-MM`, month 01 to 12. */
export const YearMonth = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "expected YYYY-MM")
  .describe("Calendar month as YYYY-MM");
export type YearMonth = z.infer<typeof YearMonth>;

/** Calendar date, `YYYY-MM-DD`, a real date (2027-02-30 is rejected). */
export const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  .refine((value) => {
    const [y, m, d] = value.split("-").map(Number);
    const date = new Date(Date.UTC(y ?? 0, (m ?? 0) - 1, d ?? 0));
    return (
      date.getUTCFullYear() === y && date.getUTCMonth() === (m ?? 0) - 1 && date.getUTCDate() === d
    );
  }, "not a real calendar date")
  .describe("Calendar date as YYYY-MM-DD");
export type IsoDate = z.infer<typeof IsoDate>;

export const Cabin = z.enum(["economy", "premium_economy", "business", "first"]);
export type Cabin = z.infer<typeof Cabin>;

/** ISO 4217 currency code, upper case. */
export const CurrencyCode = z
  .string()
  .regex(/^[A-Z]{3}$/, "expected a 3-letter upper-case ISO 4217 code");

/** IATA airport or city code, upper case. */
export const OriginCode = z
  .string()
  .regex(/^[A-Z]{3}$/, "expected a 3-letter upper-case IATA code");

/** Money in the currency's smallest unit. Always a safe integer, never a float or a string. */
export const MinorUnits = z
  .number()
  .int()
  .refine(Number.isSafeInteger, "must be a safe integer")
  .describe("Amount in the currency smallest unit (JPY has none, PHP has 2)");

/** An id made by the client: a UUID version 7. Any other version is refused. */
export const UuidV7 = z.uuid({ version: "v7" }).describe("UUID version 7, made by the client");

/** Local wall-clock time, `HH:MM`, 00:00 to 23:59. Never converted to another zone. */
export const LocalTime = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "expected HH:MM")
  .describe("Local time as HH:MM");
export type LocalTime = z.infer<typeof LocalTime>;

function isIanaZone(value: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** An IANA time zone name, for example `Asia/Tokyo`. */
export const IanaZone = z
  .string()
  .max(64)
  .refine(isIanaZone, "not a known IANA time zone")
  .describe("IANA time zone, for example Asia/Tokyo");

/**
 * A response field whose values come from a list that can grow. Requests use the closed zod enum
 * and refuse a value they do not know (400); responses use this open form: any non-empty string,
 * declared in OpenAPI with `x-extensible-enum` listing today's values and no `enum`, so a later
 * value is not a breaking change and a client parses a value it does not know yet. `TripProblem`
 * declares its `code` the same way.
 */
export function openList(values: readonly string[]) {
  return z
    .string()
    .min(1)
    .meta({ "x-extensible-enum": [...values] });
}

/** A short label. Surrounding whitespace is dropped; an empty one is refused. */
export const Title = z.string().trim().min(1).max(200);
/** Free text, such as a note. */
export const Text = z.string().max(4000);

/** Money: an integer in the currency's minor units plus its ISO 4217 code. */
export const Money = z.object({ currency: CurrencyCode, amountMinor: MinorUnits });
export type Money = z.infer<typeof Money>;

/**
 * The largest amount one request may carry: 10^12 minor units (10 billion in a currency with
 * two decimals). Budget figures are sums and per-person multiples of request amounts; keeping
 * each amount this small leaves them far inside a safe integer, and the trip change service
 * refuses a batch whose figures would still not fit (409 `conflict`).
 */
export const MAX_AMOUNT_MINOR = 1_000_000_000_000;

/** An amount a request may carry: 0 to `MAX_AMOUNT_MINOR`. */
export const NonNegativeMinorUnits = MinorUnits.refine((n) => n >= 0, "must not be negative").max(
  MAX_AMOUNT_MINOR,
);
