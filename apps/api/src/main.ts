import { serve } from "@hono/node-server";
import { AeroDataBoxFlightSchedules } from "@whenture/adapters/aerodatabox";
import { FsBlobStore } from "@whenture/adapters/fs-blob";
import { type NominatimOptions, NominatimPlaces } from "@whenture/adapters/nominatim";
import {
  createOidcJwksIdentity,
  OidcJwksConfigError,
  parseOidcJwksConfig,
} from "@whenture/adapters/oidc-jwks";
import { OidcSignIn, OidcSignInConfigError } from "@whenture/adapters/oidc-sign-in";
import { OverpassPlaces } from "@whenture/adapters/overpass";
import { WalkingEstimateRouting } from "@whenture/adapters/walking-routing";
import { createDb } from "@whenture/db";
import type { BlobStore, FlightSchedules, Places, Routing } from "@whenture/ports";
import { FakeFlightSchedules, FakePlaces } from "@whenture/ports/fakes";
import pino from "pino";
import { createApp } from "./app.ts";
import { type ApiEnv, featuresOf, loadApiEnv } from "./env.ts";
import { CALLBACK_PATH } from "./features/auth/routes.ts";
import { createFlightLookupRunner } from "./features/flights/runner.ts";
import { composePlaces } from "./features/places/compose.ts";
import { createPlaceLookupRunner } from "./features/places/runner.ts";
import { loggedError } from "./middleware/logging.ts";
import { createShutdown } from "./shutdown.ts";
import type { BrowserSignIn, Profile } from "./types.ts";

/** What the OSM adapters may be handed besides their config; tests inject a recorded `fetch`. */
export interface PlacesIo {
  fetch?: typeof fetch;
  rateLimiter?: NonNullable<NominatimOptions["rateLimiter"]>;
}

/**
 * The places port for `PLACES_PROVIDER`: `fake` gives `FakePlaces`; `osm` gives Nominatim for
 * search and Overpass for details, each with its base URL when one is set (the adapter's default
 * otherwise). Only the place lookup runner receives it; no request handler can reach it.
 */
export function placesFor(
  env: Pick<ApiEnv, "PLACES_PROVIDER" | "NOMINATIM_BASE_URL" | "OVERPASS_BASE_URL">,
  io: PlacesIo = {},
): Places {
  if (env.PLACES_PROVIDER === "fake") return new FakePlaces();
  const shared = {
    ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
    ...(io.rateLimiter === undefined ? {} : { rateLimiter: io.rateLimiter }),
  };
  return composePlaces(
    new NominatimPlaces({
      ...shared,
      ...(env.NOMINATIM_BASE_URL === undefined
        ? {}
        : { config: { baseUrl: env.NOMINATIM_BASE_URL } }),
    }),
    new OverpassPlaces({
      ...shared,
      ...(env.OVERPASS_BASE_URL === undefined
        ? {}
        : { config: { baseUrl: env.OVERPASS_BASE_URL } }),
    }),
  );
}

/**
 * The flight schedules source for `FLIGHTS_PROVIDER`: none for `none` (every lookup fails
 * `unavailable` and nothing is called), `FakeFlightSchedules` for `fake`, AeroDataBox at its base
 * URL with its key for `aerodatabox`. Only the flight lookup runner receives it.
 */
export function flightSchedulesFor(
  env: Pick<ApiEnv, "FLIGHTS_PROVIDER" | "AERODATABOX_RAPIDAPI_KEY" | "AERODATABOX_BASE_URL">,
): FlightSchedules | null {
  if (env.FLIGHTS_PROVIDER === "none") return null;
  if (env.FLIGHTS_PROVIDER === "fake") return new FakeFlightSchedules();
  // The environment check has made sure the key is set.
  const key = env.AERODATABOX_RAPIDAPI_KEY ?? "";
  return new AeroDataBoxFlightSchedules({ key, baseUrl: env.AERODATABOX_BASE_URL });
}

/**
 * Routing for the itinerary read. It runs on the request path, so it must do no I/O: the walking
 * estimate in every profile.
 */
export function routingFor(_profile: Profile): Routing {
  return new WalkingEstimateRouting();
}

/**
 * Browser sign-in at `issuer` (the first `OIDC_ISSUER`), or undefined when its settings are not
 * set, which the environment check allows only under `home`.
 */
export function signInFor(
  env: Pick<ApiEnv, "APP_ORIGIN" | "OIDC_CLIENT_ID" | "OIDC_CLIENT_SECRET">,
  issuer: string,
): BrowserSignIn | undefined {
  const { APP_ORIGIN, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET } = env;
  if (!APP_ORIGIN || !OIDC_CLIENT_ID || !OIDC_CLIENT_SECRET) return undefined;
  const service = new OidcSignIn({
    issuer,
    clientId: OIDC_CLIENT_ID,
    clientSecret: OIDC_CLIENT_SECRET,
    callbackUrl: `${APP_ORIGIN}${CALLBACK_PATH}`,
  });
  return { service, appOrigin: APP_ORIGIN };
}

/**
 * The store of booking files for `FILES_STORE`, or undefined when it is unset. The S3
 * client is big, so it is loaded only when chosen. Bad S3 settings stop the API like any other bad
 * setting.
 */
async function fileStoreFor(
  env: Pick<ApiEnv, "FILES_STORE" | "FILES_FS_ROOT">,
): Promise<BlobStore | undefined> {
  if (env.FILES_STORE === "fs" && env.FILES_FS_ROOT !== undefined) {
    return new FsBlobStore(env.FILES_FS_ROOT);
  }
  if (env.FILES_STORE !== "s3") return undefined;
  const s3 = await import("@whenture/adapters/s3-blob");
  try {
    return new s3.S3BlobStore(s3.parseS3BlobConfig(process.env, "FILES_S3_"));
  } catch (error) {
    if (!(error instanceof s3.S3BlobConfigError)) throw error;
    console.error(`Invalid environment: ${error.message}`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const env = loadApiEnv();

  let oidc: ReturnType<typeof parseOidcJwksConfig>;
  let signIn: BrowserSignIn | undefined;
  try {
    oidc = parseOidcJwksConfig({
      OIDC_ISSUER: env.OIDC_ISSUER,
      OIDC_AUDIENCE: env.OIDC_AUDIENCE,
      OIDC_JWKS_URL: env.OIDC_JWKS_URL,
      OIDC_JWKS_FILE: env.OIDC_JWKS_FILE,
    });
    const issuer = oidc.issuers[0]?.issuer;
    if (env.WHENTURE_PROFILE === "cloud" && issuer !== undefined) signIn = signInFor(env, issuer);
  } catch (error) {
    if (!(error instanceof OidcJwksConfigError || error instanceof OidcSignInConfigError)) {
      throw error;
    }
    console.error(`Invalid environment: ${error.message}`);
    process.exit(1);
  }

  const files = await fileStoreFor(env);
  const log = pino({ level: env.LOG_LEVEL });
  const places = placesFor(env);
  const identity = await createOidcJwksIdentity(oidc);
  const db = createDb(env.API_DATABASE_URL, { role: "api", max: env.API_DB_POOL_MAX });
  const runner = createPlaceLookupRunner({ db, places, log });
  const flights = createFlightLookupRunner({
    db,
    schedules: flightSchedulesFor(env),
    log,
    softDaily: env.FLIGHT_LOOKUPS_SOFT_DAILY,
    hardWeekly: env.FLIGHT_LOOKUPS_HARD_WEEKLY,
  });
  const app = createApp(
    {
      db,
      identity,
      log,
      now: () => new Date(),
      routing: routingFor(env.WHENTURE_PROFILE),
      lookups: runner,
      profile: env.WHENTURE_PROFILE,
      features: featuresOf(env),
      ...(files === undefined ? {} : { files }),
      ...(signIn === undefined ? {} : { signIn }),
      ...(env.WEB_ROOT === undefined ? {} : { webRoot: env.WEB_ROOT }),
    },
    { flights },
  );

  const server = serve({ fetch: app.fetch, hostname: env.API_HOST, port: env.API_PORT }, (info) => {
    const { WHENTURE_PROFILE: profile, FILES_STORE: store = "off" } = env;
    log.info(
      { host: info.address, port: info.port, profile, files: store, flights: env.FLIGHTS_PROVIDER },
      "listening",
    );
    // Picks up what a stopped process or a trip import left queued, and tidies old rows.
    runner.start();
    flights.start();
  });

  const shutdown = createShutdown({
    closeServer: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        if ("closeIdleConnections" in server) server.closeIdleConnections();
      }),
    // The runner uses the pool, so it stops before the pool ends.
    closePool: async () => {
      await Promise.all([runner.stop(), flights.stop()]);
      await db.$client.end({ timeout: 5 });
    },
  });

  process.once("SIGTERM", () => {
    shutdown().then(
      () => {
        log.info("stopped");
        process.exit(0);
      },
      (error: unknown) => {
        log.error({ err: error instanceof Error ? loggedError(error) : error }, "shutdown failed");
        process.exit(1);
      },
    );
  });
}

// Run only as the entry point, so tests can import the composition helpers above.
if (import.meta.main) await main();
