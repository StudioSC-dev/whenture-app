import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv, AppDeps } from "../types.ts";

/** Server-side feature flags for the later integrations. Each is off unless its variable is "true". */
export const FEATURE_FLAGS = ["ttExpenses", "hermesMcp", "comments"] as const;
export type FeatureFlag = (typeof FEATURE_FLAGS)[number];
export type FeatureFlags = Readonly<Record<FeatureFlag, boolean>>;

/** The environment variable behind each flag. */
export const FEATURE_ENV = {
  ttExpenses: "FEATURE_TT_EXPENSES",
  hermesMcp: "FEATURE_HERMES_MCP",
  comments: "FEATURE_COMMENTS",
} as const satisfies Record<FeatureFlag, string>;

export const NO_FEATURES: FeatureFlags = { ttExpenses: false, hermesMcp: false, comments: false };

/** The routes behind each flag: a router that `createApp` mounts only while the flag is on. */
export type FeatureRoutes = Partial<Record<FeatureFlag, (deps: AppDeps) => OpenAPIHono<ApiEnv>>>;

/** The production routes behind each flag. None yet: no production feature uses a flag. */
export const FEATURE_ROUTES: FeatureRoutes = {};
