import { z } from "zod";
import { YearMonth } from "./common.ts";
import { Reason } from "./reasons.ts";

export const Score = z.enum(["good", "ok", "avoid"]);
export type Score = z.infer<typeof Score>;

export const YearMonthCell = z.object({
  month: YearMonth,
  score: Score.nullable(),
  earlyEstimate: z
    .boolean()
    .describe("True exactly when history_days < 60: the score rests on little price history"),
  reasons: z.array(Reason),
});
export type YearMonthCell = z.infer<typeof YearMonthCell>;

export const YearDestination = z.object({
  id: z.uuid(),
  name: z.string(),
  country: z.string(),
  isLocal: z.boolean(),
  months: z.array(YearMonthCell),
});
export type YearDestination = z.infer<typeof YearDestination>;

export const YearResponse = z.object({
  from: YearMonth,
  months: z.array(YearMonth).length(12),
  destinations: z.array(YearDestination),
});
export type YearResponse = z.infer<typeof YearResponse>;
