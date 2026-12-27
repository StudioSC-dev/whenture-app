import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Logger } from "../log.ts";
import type { Cabin } from "../sources/types.ts";

/**
 * One exact-date watch: a planned trip whose fares are checked for its own dates. Watches live in
 * the JSON file named by SCRAPER_EXACT_WATCHES_FILE until the app's `price_watch` table exists.
 * Dates are local calendar dates; airports match the destination seed.
 */
export type ExactDateWatch = {
  destination: string;
  origin: string;
  airports: readonly string[];
  departDate: string;
  returnDate: string;
  cabins: readonly Cabin[];
  timesPerDay: number;
  priority: number;
};

const iata = z.string().regex(/^[A-Z]{3}$/, "must be a 3-letter airport code");

const calendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date, yyyy-mm-dd")
  .refine((value) => {
    const d = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
  }, "must be a real calendar date");

const cabins = [
  "economy",
  "premium_economy",
  "business",
  "first",
] as const satisfies readonly Cabin[];

const watchSchema = z
  .object({
    destination: z.string().min(1),
    origin: iata,
    airports: z.array(iata).min(1),
    departDate: calendarDate,
    returnDate: calendarDate,
    cabins: z.array(z.enum(cabins)).min(1),
    timesPerDay: z.number().int().positive(),
    priority: z.number().int().positive(),
  })
  .strict()
  .refine((w) => w.returnDate >= w.departDate, {
    path: ["returnDate"],
    message: "must not be before departDate",
  });

/** The watch file: an array of `ExactDateWatch`. */
export const exactDateWatchesSchema: z.ZodType<ExactDateWatch[]> = z.array(watchSchema);

/** Thrown when the watch file cannot be read or holds no valid watches; names the file. */
export class ExactWatchesError extends Error {}

/**
 * Reads and validates the watch file at startup (`run` mode only) and logs one line with the
 * number of watches and the file. Throws `ExactWatchesError` naming the file, and the field for a
 * validation failure, so a bad file stops the scraper before it schedules anything.
 */
export function loadExactDateWatches(file: string, log: Logger): readonly ExactDateWatch[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "error";
    throw new ExactWatchesError(`SCRAPER_EXACT_WATCHES_FILE: cannot read ${file} (${code})`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ExactWatchesError(`SCRAPER_EXACT_WATCHES_FILE: ${file} is not valid JSON: ${reason}`);
  }
  const result = exactDateWatchesSchema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const field = issue.path
        .map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`))
        .join("")
        .replace(/^\./, "");
      return `${field === "" ? "(file)" : field}: ${issue.message}`;
    });
    throw new ExactWatchesError(
      `SCRAPER_EXACT_WATCHES_FILE: ${file} has an invalid watch: ${issues.join("; ")}`,
    );
  }
  log("exact-date watches loaded", { count: result.data.length, file });
  return result.data;
}
