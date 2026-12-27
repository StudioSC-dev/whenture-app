/**
 * Build-time settings of the web app, read from the environment of `vite build` (and `vite dev`)
 * and compiled into the bundle as constants (see `define` in vite.config.ts). Nothing here is a
 * secret, and nothing is about the sign-in service: those settings are the API's.
 *
 * - WHENTURE_PROFILE: `home` (default, today's price app) or `cloud` (the trip planner: no price
 *   screens, sign-in through the API).
 * - WHENTURE_ENV: under `cloud`, the dev bearer paste is offered only when this is exactly `dev`.
 *   The home build always offers it, as today.
 */

import { API_NAVIGATION_DENYLIST } from "@whenture/config/api-paths";

export type WebProfile = "home" | "cloud";

export interface WebBuildConfig {
  profile: WebProfile;
  devSignIn: boolean;
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/**
 * Validates the build environment; throws one error listing every bad variable. Checked by hand,
 * not with zod: vite.config.ts loads this at build time and the web package has no zod dependency.
 */
export function parseWebBuildConfig(
  env: Readonly<Record<string, string | undefined>>,
): WebBuildConfig {
  const problems: string[] = [];
  const rawProfile = optional(env.WHENTURE_PROFILE) ?? "home";
  const profile: WebProfile = rawProfile === "cloud" ? "cloud" : "home";
  if (rawProfile !== "home" && rawProfile !== "cloud") {
    problems.push(`WHENTURE_PROFILE: must be "home" or "cloud", got ${JSON.stringify(rawProfile)}`);
  }

  if (problems.length > 0)
    throw new Error(`Invalid web build environment:\n  ${problems.join("\n  ")}`);
  return { profile, devSignIn: profile === "home" || env.WHENTURE_ENV === "dev" };
}

/** The `define` entries that put the settings into the bundle as literal constants. */
export function webBuildDefines(config: WebBuildConfig): Record<string, string> {
  return {
    __WHENTURE_PROFILE__: JSON.stringify(config.profile),
    __WHENTURE_DEV_SIGN_IN__: JSON.stringify(config.devSignIn),
  };
}

/**
 * The home build's navigation denylist, unchanged: Workbox answers every navigation outside
 * `/v1/` with the app shell (the home server's web app and API do not share one origin).
 */
export const HOME_NAVIGATION_DENYLIST = /^\/v1\//;

/**
 * Navigations the service worker must never answer with the app shell. In the cloud build the
 * API shares the origin, so that is every path the API owns (`@whenture/config/api-paths`, the
 * definition the API itself uses): `/v1`, anything under it and `/openapi.json`, percent-encoded
 * forms included. The home build keeps its original rule.
 */
export function navigationDenylist(profile: WebProfile): RegExp {
  return profile === "cloud" ? API_NAVIGATION_DENYLIST : HOME_NAVIGATION_DENYLIST;
}
