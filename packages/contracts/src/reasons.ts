import { z } from "zod";

export const ReasonKind = z.enum(["price", "season", "holiday", "weather"]);
export type ReasonKind = z.infer<typeof ReasonKind>;

export const Reason = z.object({
  text: z.string(),
  kind: ReasonKind,
});
export type Reason = z.infer<typeof Reason>;

/** Shape of `window_score.reasons` when `reasons_version` is 1. */
export const ReasonsV1 = z.array(Reason).describe("window_score.reasons when reasons_version is 1");
export type ReasonsV1 = z.infer<typeof ReasonsV1>;
