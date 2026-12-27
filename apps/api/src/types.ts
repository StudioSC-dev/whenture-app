import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Db } from "@whenture/db";
import type { BlobStore, Identity, Routing, SignIn } from "@whenture/ports";
import type { Logger } from "pino";
import type { FeatureFlags } from "./features/flags.ts";

/**
 * Build profiles. `home` is the home server's price app and the default; `cloud` is the trip
 * planner any container host can run, with no price surface.
 */
export const PROFILES = ["home", "cloud"] as const;
export type Profile = (typeof PROFILES)[number];

/**
 * What a request may ask of the place lookup runner: to run, and to say when it has tried a
 * search. It gives no access to the places port, and no error from a run comes back through it.
 */
export interface PlaceLookups {
  /**
   * Starts a run, or asks the run in progress for one more pass. Returns at once. Call it only
   * after the lookup is committed. Does nothing once the runner has been stopped.
   */
  start(): void;
  /**
   * Resolves once this process has finished an attempt at the search, the run has ended, 2 seconds
   * have passed or `signal` aborts, whichever comes first. At once when there is no run.
   */
  attempted(searchId: string, signal: AbortSignal): Promise<void>;
}

/** Browser sign-in with our own session cookie. */
export interface BrowserSignIn {
  /** The outside sign-in service. Only the callback and the start of a sign-in call it. */
  service: SignIn;
  /** The app's origin exactly as a browser sends it, for redirects and the `Origin` check. */
  appOrigin: string;
}

/** Everything the app needs from outside. Built in main.ts; tests pass fakes. */
export interface AppDeps {
  db: Db;
  identity: Identity;
  log: Logger;
  /** Wall-clock time: request ids and, later, "this month" in Manila. */
  now: () => Date;
  /**
   * Travel time between stops for the itinerary read. Runs on the request path, so it must do no
   * I/O: the walking estimate in every profile. There is deliberately no places member: place
   * lookups run in the place lookup runner, never inside a request.
   */
  routing: Routing;
  /** The place lookup runner, as requests see it. Default none: lookups stay queued. */
  lookups?: PlaceLookups;
  /** Which routes exist. Default `home`. */
  profile?: Profile;
  /** Required under `cloud`. `home` ignores it: no sign-in routes, and no session cookie counts. */
  signIn?: BrowserSignIn;
  /**
   * Where the files of bookings are kept. Without one files are off: their routes are not mounted,
   * while bookings still list their files and removing one still works.
   */
  files?: BlobStore;
  /** Server-side feature flags; a disabled feature's routes are not mounted. Default all off. */
  features?: FeatureFlags;
  /** A built web app to serve next to `/v1` on the same origin. Default none. */
  webRoot?: string;
}

/** Values middleware puts on the request context. `userId` is set only on `/v1/*` routes. */
export type ApiEnv = {
  Variables: {
    requestId: string;
    userId: string;
  };
};

export type ApiApp = OpenAPIHono<ApiEnv>;
