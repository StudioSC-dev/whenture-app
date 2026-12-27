import { OpenAPIHono } from "@hono/zod-openapi";
import { etag } from "hono/etag";
import { signInRouter } from "./features/auth/routes.ts";
import { filesRouter } from "./features/files/routes.ts";
import { fileStorage } from "./features/files/storage.ts";
import {
  FEATURE_FLAGS,
  FEATURE_ROUTES,
  type FeatureRoutes,
  NO_FEATURES,
} from "./features/flags.ts";
import { flightsRouter } from "./features/flights/routes.ts";
import type { FlightLookups } from "./features/flights/types.ts";
import { placesRouter } from "./features/places/routes.ts";
import { bearerAuth, pricesRouter } from "./features/prices/routes.ts";
import { sessionRouter } from "./features/session/routes.ts";
import { tripsRouter } from "./features/trips/routes.ts";
import { auth } from "./middleware/auth.ts";
import { compression } from "./middleware/compression.ts";
import { errors, notFound, onError } from "./middleware/errors.ts";
import { requestLog } from "./middleware/logging.ts";
import { requestId } from "./middleware/request-id.ts";
import { timing } from "./middleware/timing.ts";
import type { ApiApp, ApiEnv, AppDeps } from "./types.ts";
import { OPENAPI_PATH, webFallback, webStatic } from "./web/static.ts";

export type { ApiApp, ApiEnv, AppDeps, Profile } from "./types.ts";
/** Where the API serves its own OpenAPI document: the routes this process mounted, no more. */
export { OPENAPI_PATH };

export interface AppOptions {
  /** Monotonic milliseconds for `Server-Timing` and log durations. Default `performance.now`. */
  clock?: () => number;
  /** The routes behind each feature flag. Default the production set; tests pass their own. */
  featureRoutes?: FeatureRoutes;
  /** The longest one file storage call may take, in ms. Default 20 seconds. */
  storageLimitMs?: number;
  /** The flight lookup runner, as requests see it. Default none: lookups stay queued. */
  flights?: FlightLookups;
}

/**
 * The Hono app: middleware in a fixed order, `GET /healthz`, the OpenAPI document (cloud profile
 * or an enabled feature flag only), then the feature routes for the profile. Everything under `/v1` needs a signed-in user, checked before route
 * matching, so an unmounted `/v1` path is 401 without a bearer and 404 with one. The browser
 * sign-in routes, `cloud` only, are the exception and are mounted before that check. The `home`
 * profile mounts the price routes; `cloud` mounts none of them, only the session check. Both mount the trip and place search routes, and the file routes when there is a file store. A feature
 * flag's routes are mounted only while `deps.features` has it on, so a disabled feature is 404 and
 * absent from the served document. With `deps.webRoot` the built web app is served from the same
 * origin: its files, and `index.html` for any other path outside `/v1`. No globals: all I/O comes
 * in through `deps`.
 */
export function createApp(deps: AppDeps, options: AppOptions = {}): ApiApp {
  const clock = options.clock ?? (() => performance.now());
  const profile = deps.profile ?? "home";
  const browser = profile === "cloud" ? deps.signIn : undefined;
  if (profile === "cloud" && browser === undefined) {
    throw new Error("The cloud profile needs `signIn`: nobody could sign in without it");
  }
  const app = new OpenAPIHono<ApiEnv>();

  app.use(requestId(deps.now));
  app.use(timing(clock));
  app.use(requestLog(deps.log, clock));
  app.use(errors());
  app.use(compression());
  // Before the sign-in check, which would refuse a traveler who is only now signing in.
  if (browser !== undefined) app.route("/", signInRouter(deps, browser));
  app.use("/v1/*", auth(deps, browser));
  const files =
    deps.files === undefined
      ? undefined
      : fileStorage(deps.files, deps.log, options.storageLimitMs);
  // Before the ETag: a download carries none, and never answers 304.
  if (files !== undefined) app.route("/", filesRouter(deps, files));
  // Flight lookups, both profiles. Before the ETag too: a poll is never answered 304.
  app.route("/", flightsRouter(deps, options.flights));
  app.use("/v1/*", etag({ weak: true }));
  app.onError(onError);
  app.notFound(deps.webRoot === undefined ? notFound : webFallback(deps.webRoot));

  // OpenAPI document only: the bearer scheme the `/v1` routes name in their `security`.
  app.openAPIRegistry.registerComponent("securitySchemes", bearerAuth, {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
  });

  app.get("/healthz", (c) => c.json({ ok: true }));
  const features = deps.features ?? NO_FEATURES;
  // The home server serves no document, as before the cloud profile; the cloud profile and any
  // enabled feature flag serve the document of what this process mounted.
  if (profile === "cloud" || FEATURE_FLAGS.some((flag) => features[flag])) {
    app.doc31(OPENAPI_PATH, {
      openapi: "3.1.0",
      info: { title: "Whenture API", version: "1.0.0" },
    });
  }
  if (profile === "home") app.route("/", pricesRouter(deps));
  else app.route("/", sessionRouter());
  // The trip planner and place search: both profiles, behind no feature flag.
  app.route("/", tripsRouter(deps, files));
  app.route("/", placesRouter(deps));
  const featureRoutes = options.featureRoutes ?? FEATURE_ROUTES;
  for (const flag of FEATURE_FLAGS) {
    const routes = featureRoutes[flag];
    if (routes && features[flag]) app.route("/", routes(deps));
  }
  // Last, so every API route wins over a file of the same name.
  if (deps.webRoot !== undefined) app.use("*", webStatic(deps.webRoot));

  return app;
}
