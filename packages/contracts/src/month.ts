import { z } from "zod";
import { Cabin, CurrencyCode, IsoDate, MinorUnits, OriginCode, YearMonth } from "./common.ts";

/** One stored price, copied from that filter's own `flight_price_latest` row. */
export const Quote = z.object({
  priceMinor: MinorUnits,
  currency: CurrencyCode,
  nights: z.number().nullable(),
  observedAt: z.iso.datetime({ offset: true }),
});
export type Quote = z.infer<typeof Quote>;

export const MonthDay = z.object({
  date: IsoDate,
  preferred: Quote.nullable(),
  cheapest: Quote.nullable(),
});
export type MonthDay = z.infer<typeof MonthDay>;

export const MonthResponse = z.object({
  destinationId: z.uuid(),
  origin: OriginCode,
  month: YearMonth,
  cabin: Cabin,
  days: z.array(MonthDay),
});
export type MonthResponse = z.infer<typeof MonthResponse>;
