import { z } from "zod";

export type S3BlobConfig = {
  /** Full URL of the S3 API endpoint. */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** True for servers that need `https://host/bucket/key` rather than `https://bucket.host/key`. */
  forcePathStyle: boolean;
};

/** A setting is missing or invalid. The message names the setting and never holds a value. */
export class S3BlobConfigError extends Error {
  readonly settings: readonly string[];

  constructor(settings: readonly string[], detail: string) {
    super(`Invalid S3 storage settings: ${detail}`);
    this.name = "S3BlobConfigError";
    this.settings = settings;
  }
}

const SETTINGS = [
  "ENDPOINT",
  "REGION",
  "BUCKET",
  "ACCESS_KEY_ID",
  "SECRET_ACCESS_KEY",
  "FORCE_PATH_STYLE",
] as const;

const blank = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

/**
 * Reads the S3 settings from an environment, with every name starting with `prefix`
 * (default `S3_`): ENDPOINT, REGION, BUCKET, ACCESS_KEY_ID, SECRET_ACCESS_KEY and the optional
 * FORCE_PATH_STYLE (`true` or `false`, default `false`). A blank value counts as unset. Throws
 * `S3BlobConfigError`, whose message lists the offending setting names and no values.
 */
export function parseS3BlobConfig(
  env: Record<string, string | undefined>,
  prefix = "S3_",
): S3BlobConfig {
  const raw: Record<string, string | undefined> = {};
  for (const name of SETTINGS) raw[name] = blank(env[`${prefix}${name}`]);

  const schema = z.object({
    ENDPOINT: z.string({ error: "is required" }).refine((v) => {
      try {
        const url = new URL(v);
        return url.protocol === "http:" || url.protocol === "https:";
      } catch {
        return false;
      }
    }, "must be an http or https URL"),
    REGION: z.string({ error: "is required" }),
    BUCKET: z.string({ error: "is required" }).regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, {
      error: "must be a bucket name of 3 to 63 lowercase letters, digits, dots or hyphens",
    }),
    ACCESS_KEY_ID: z.string({ error: "is required" }),
    SECRET_ACCESS_KEY: z.string({ error: "is required" }),
    FORCE_PATH_STYLE: z
      .enum(["true", "false"], { error: "must be true or false" })
      .optional()
      .default("false"),
  });

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const problems = new Map<string, string>();
    for (const issue of parsed.error.issues) {
      const name = `${prefix}${String(issue.path[0] ?? "")}`;
      if (!problems.has(name)) problems.set(name, issue.message);
    }
    throw new S3BlobConfigError(
      [...problems.keys()],
      [...problems].map(([name, message]) => `${name} ${message}`).join("; "),
    );
  }
  const v = parsed.data;
  return {
    endpoint: v.ENDPOINT,
    region: v.REGION,
    bucket: v.BUCKET,
    accessKeyId: v.ACCESS_KEY_ID,
    secretAccessKey: v.SECRET_ACCESS_KEY,
    forcePathStyle: v.FORCE_PATH_STYLE === "true",
  };
}
