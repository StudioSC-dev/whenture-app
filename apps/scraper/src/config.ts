import { FsBlobStore } from "@whenture/adapters/fs-blob";
import { type EnvOptions, loadEnv, z } from "@whenture/config/env";
import type { BlobStore } from "@whenture/ports";
import { DEFAULT_DAILY_JOB_CAP } from "./jobs/pacing.ts";

const blobFields = {
  BLOB_STORE: z.enum(["fs", "s3"]).default("fs"),
  BLOB_FS_ROOT: z.string().min(1).optional(),
  TZ: z.string().min(1).optional(),
};

type BlobFields = { BLOB_STORE: "fs" | "s3"; BLOB_FS_ROOT?: string | undefined };

function requireFsRoot(env: BlobFields, ctx: z.RefinementCtx): void {
  if (env.BLOB_STORE === "fs" && env.BLOB_FS_ROOT === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["BLOB_FS_ROOT"],
      message: "required when BLOB_STORE is fs",
    });
  }
}

const positiveInt = z.coerce.number().int().positive();

/** Capture mode needs only file storage. */
export const captureEnvSchema = z.object(blobFields).superRefine(requireFsRoot);

const sourceIds = ["google_flights", "booking", "agoda", "stub"] as const;

/**
 * `run` mode adds the database and the scraper's limits. ntfy is deferred: alerts go to the log.
 *
 * SCRAPER_SOURCES: comma-separated source ids this process schedules and runs. Default
 * `google_flights`. `stub` is the fake source for dry runs and tests: it opens no browser and
 * contacts no site. A source whose capabilities are all off gets no jobs.
 *
 * SCRAPER_PACING_SCALE: multiplies every wait (page loads, gaps between jobs, memory re-checks,
 * lock retries, idle polls, the 10-minute scheduler tick, floored at 5 s) and the spread of
 * `scheduled_for` inside a window. Default 1, the real pacing; anything lower is for dry runs
 * only. Time windows are never scaled.
 *
 * SCRAPER_DAILY_JOB_CAP: page loads per Manila calendar day for a paced source (Google Flights),
 * across all job kinds. Default 6. Never scaled.
 *
 * SCRAPER_EXACT_WATCHES_FILE: path of the JSON file holding the exact-date watches (an array of
 * `ExactDateWatch`, watchlist/exact-dates.ts). Required; read and validated before the scheduler
 * starts. `capture` does not need it.
 */
export const runEnvSchema = z
  .object({
    ...blobFields,
    DATABASE_URL: z.string().min(1),
    SCRAPER_ID: z.string().min(1),
    SCRAPER_MIN_HOST_FREE_MB: positiveInt,
    SCRAPER_BROWSER_LIMIT_MB: positiveInt,
    SCRAPER_MAX_JOBS_PER_BROWSER: positiveInt,
    SCRAPER_SOURCES: z
      .string()
      .default("google_flights")
      .transform((value) =>
        value
          .split(",")
          .map((id) => id.trim())
          .filter((id) => id !== ""),
      )
      .pipe(z.array(z.enum(sourceIds)).min(1)),
    SCRAPER_PACING_SCALE: z.coerce.number().positive().max(1).default(1),
    SCRAPER_DAILY_JOB_CAP: positiveInt.default(DEFAULT_DAILY_JOB_CAP),
    SCRAPER_EXACT_WATCHES_FILE: z.string().min(1),
  })
  .superRefine(requireFsRoot);

export type CaptureEnv = z.infer<typeof captureEnvSchema>;
export type RunEnv = z.infer<typeof runEnvSchema>;

export function loadCaptureEnv(options?: EnvOptions): CaptureEnv {
  return loadEnv(captureEnvSchema, options);
}

export function loadRunEnv(options?: EnvOptions): RunEnv {
  return loadEnv(runEnvSchema, options);
}

/** Picks the BlobStore adapter from BLOB_STORE. Only `fs` exists in Phase 0. */
export function createBlobStore(env: BlobFields): BlobStore {
  if (env.BLOB_STORE === "s3") {
    throw new Error("BLOB_STORE=s3 is not available yet; use BLOB_STORE=fs with BLOB_FS_ROOT");
  }
  if (env.BLOB_FS_ROOT === undefined) throw new Error("BLOB_FS_ROOT is required for BLOB_STORE=fs");
  return new FsBlobStore(env.BLOB_FS_ROOT);
}
