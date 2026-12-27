import { z } from "zod";
import { Cabin, OriginCode, YearMonth } from "./common.ts";

/** `GET /v1/year`. `from` defaults to the current month in Asia/Manila, applied by the route. */
export const YearQuery = z.object({
  from: YearMonth.optional(),
  local: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});
export type YearQuery = z.infer<typeof YearQuery>;

/** `GET /v1/destinations/{destinationId}/month`, path. */
export const MonthPath = z.object({
  destinationId: z.uuid(),
});
export type MonthPath = z.infer<typeof MonthPath>;

/** `GET /v1/destinations/{destinationId}/month`, query. */
export const MonthQuery = z.object({
  month: YearMonth,
  cabin: Cabin,
  origin: OriginCode,
});
export type MonthQuery = z.infer<typeof MonthQuery>;
