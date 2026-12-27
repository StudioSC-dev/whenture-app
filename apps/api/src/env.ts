import { relative, sep } from "node:path";
import { type EnvOptions, loadEnv, z } from "@whenture/config/env";
import { FEATURE_ENV, type FeatureFlag, type FeatureFlags } from "./features/flags.ts";
import { PROFILES } from "./types.ts";

const postgresUrl = z
  .string()
  .regex(/^postgres(ql)?:\/\//, "must be a postgres:// or postgresql:// URL");

/** A server-side feature flag: off unless exactly "true"; any value but "true" or "false" is refused. */
const featureFlag = z
  .enum(["true", "false"], { message: 'must be "true" or "false"' })
  .optional()
  .transform((value) => value === "true");

/** An optional `http` or `https` URL; empty counts as unset. */
const optionalHttpUrl = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined)
  .pipe(z.url({ protocol: /^https?$/ }).optional());

/** A text setting; empty or blank counts as unset. */
const optionalText = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined);

/** The flight source's gateway, unless `AERODATABOX_BASE_URL` says otherwise. */
const AERODATABOX_BASE_URL = "https://aerodatabox.p.rapidapi.com";

/** A cap on flight lookups: a whole number of 1 or more. Empty counts as unset. */
const lookupCap = (fallback: number) => {
  const message = "must be a whole number of 1 or more";
  return z
    .string()
    .optional()
    .transform((value) => {
      const text = value?.trim();
      if (!text) return fallback;
      return /^\d+$/.test(text) ? Number(text) : Number.NaN;
    })
    .pipe(z.number({ message }).int(message).min(1, message));
};

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Whether `value` is an origin exactly as a browser sends it, over https or on this machine. */
function isAppOrigin(value: string): boolean {
  const url = URL.parse(value);
  if (url === null || url.origin !== value) return false;
  return (
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  );
}

/** Whether `path` is the directory `dir` or inside it. Relative paths start where the API does. */
function isWithin(dir: string, path: string): boolean {
  const way = relative(dir, path);
  return way !== ".." && !way.startsWith(`..${sep}`);
}

/** What browser sign-in needs: required under `cloud`, unused under `home`. */
const SIGN_IN_SETTINGS = ["APP_ORIGIN", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"] as const;

const apiSettings = z.object({
  WHENTURE_PROFILE: z.enum(PROFILES).default("home"),
  API_DATABASE_URL: postgresUrl,
  API_DB_POOL_MAX: z.coerce.number().int().positive().default(5),
  API_PORT: z.coerce.number().int().min(0).max(65535).default(8787),
  API_HOST: z.string().min(1).default("127.0.0.1"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  OIDC_ISSUER: z.string().min(1),
  OIDC_AUDIENCE: z.string().min(1),
  OIDC_JWKS_URL: z.string().optional(),
  OIDC_JWKS_FILE: z.string().optional(),
  APP_ORIGIN: z
    .string()
    .optional()
    .transform((value) => value || undefined)
    .pipe(
      z
        .string()
        .refine(
          isAppOrigin,
          "must be the origin as a browser sends it, such as https://app.example.com: lower case, no path, trailing slash or default port; plain http only on a loopback host",
        )
        .optional(),
    ),
  OIDC_CLIENT_ID: optionalText,
  OIDC_CLIENT_SECRET: optionalText,
  WEB_ROOT: z
    .string()
    .optional()
    .transform((value) => value?.trim() || undefined),
  FEATURE_TT_EXPENSES: featureFlag,
  FEATURE_HERMES_MCP: featureFlag,
  FEATURE_COMMENTS: featureFlag,
  PLACES_PROVIDER: z.enum(["fake", "osm"]).default("fake"),
  NOMINATIM_BASE_URL: optionalHttpUrl,
  OVERPASS_BASE_URL: optionalHttpUrl,
  FILES_STORE: optionalText.pipe(z.enum(["fs", "s3"], 'must be "fs" or "s3"').optional()),
  FILES_FS_ROOT: optionalText,
  FLIGHTS_PROVIDER: z.enum(["none", "fake", "aerodatabox"]).default("none"),
  AERODATABOX_RAPIDAPI_KEY: optionalText,
  AERODATABOX_BASE_URL: optionalHttpUrl.transform((value) => value ?? AERODATABOX_BASE_URL),
  FLIGHT_LOOKUPS_SOFT_DAILY: lookupCap(10),
  FLIGHT_LOOKUPS_HARD_WEEKLY: lookupCap(35),
});

/**
 * The API's environment. `API_DATABASE_URL` is a login in `whenture_api`, never the owner.
 * `OIDC_ISSUER`, `OIDC_AUDIENCE` and the JWKS source configure the `oidc-jwks` Identity adapter,
 * which checks those rules itself. `WHENTURE_PROFILE` picks the build profile (`home` by default).
 * `FEATURE_*` are the server-side feature flags. `WEB_ROOT`, when set, is the built web app the API
 * serves next to `/v1` (the cloud image sets it); empty counts as unset. `PLACES_PROVIDER` picks the
 * place search and details adapters (`fake` by default, or `osm`); `NOMINATIM_BASE_URL` and
 * `OVERPASS_BASE_URL` override the `osm` adapters' default endpoints (empty counts as unset).
 * Under `cloud`, travelers sign in at the first `OIDC_ISSUER` as the client `OIDC_CLIENT_ID`, and
 * `APP_ORIGIN` is the one origin they use. `FILES_STORE` picks where the files of bookings are
 * kept: the directory `FILES_FS_ROOT`, or the bucket in `FILES_S3_*`, which the `s3-blob` adapter
 * reads and checks itself. Unset turns files off. The directory must be apart from `WEB_ROOT`, whose
 * files are served without a sign-in. `FLIGHTS_PROVIDER` picks the flight schedules source: `none`
 * (the default: every lookup fails `unavailable` and no call is made), `fake` or `aerodatabox`,
 * which needs `AERODATABOX_RAPIDAPI_KEY` and calls `AERODATABOX_BASE_URL`.
 * `FLIGHT_LOOKUPS_SOFT_DAILY` and `FLIGHT_LOOKUPS_HARD_WEEKLY` are the caps on calls to it.
 */
export const apiEnvSchema = apiSettings.superRefine((env, ctx) => {
  if (env.FLIGHTS_PROVIDER === "aerodatabox" && env.AERODATABOX_RAPIDAPI_KEY === undefined) {
    const message = "missing (FLIGHTS_PROVIDER=aerodatabox needs it)";
    ctx.addIssue({ code: "custom", path: ["AERODATABOX_RAPIDAPI_KEY"], message });
  }
  if (env.FILES_STORE === "fs" && env.FILES_FS_ROOT === undefined) {
    const message = "missing (FILES_STORE=fs needs it)";
    ctx.addIssue({ code: "custom", path: ["FILES_FS_ROOT"], message });
  }
  if (env.FILES_STORE === "fs" && env.FILES_FS_ROOT !== undefined && env.WEB_ROOT !== undefined) {
    const [files, web] = [env.FILES_FS_ROOT, env.WEB_ROOT];
    if (isWithin(web, files) || isWithin(files, web)) {
      const message = "must not be, hold or be inside WEB_ROOT, which anyone can read";
      ctx.addIssue({ code: "custom", path: ["FILES_FS_ROOT"], message });
    }
  }
  if (env.WHENTURE_PROFILE !== "cloud") return;
  for (const name of SIGN_IN_SETTINGS) {
    if (env[name] !== undefined) continue;
    ctx.addIssue({ code: "custom", path: [name], message: "missing (the cloud profile needs it)" });
  }
});

export type ApiEnv = z.infer<typeof apiEnvSchema>;

/** Validates the environment; on a missing or bad variable logs one line per variable, exits 1. */
export function loadApiEnv(options?: EnvOptions): ApiEnv {
  return loadEnv(apiEnvSchema, options);
}

/** The feature flags from a validated environment, for `AppDeps.features`. */
export function featuresOf(env: ApiEnv): FeatureFlags {
  const flags = {} as Record<FeatureFlag, boolean>;
  for (const [flag, name] of Object.entries(FEATURE_ENV) as [FeatureFlag, keyof ApiEnv][]) {
    flags[flag] = env[name] === true;
  }
  return flags;
}
