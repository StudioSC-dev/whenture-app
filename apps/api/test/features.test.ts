import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createDb, type Db } from "@whenture/db";
import { FakeIdentity } from "@whenture/ports/fakes";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DEV_AUDIENCE, DEV_ISSUER } from "../dev/issuer.ts";
import { generateOpenApi } from "../scripts/openapi.ts";
import { type ApiApp, OPENAPI_PATH, type Profile } from "../src/app.ts";
import { type ApiEnv, featuresOf, loadApiEnv } from "../src/env.ts";
import {
  FEATURE_ENV,
  FEATURE_FLAGS,
  FEATURE_ROUTES,
  type FeatureFlag,
  type FeatureFlags,
} from "../src/features/flags.ts";
import { testFeaturePath, testFeatureRoutes } from "./feature-routes.ts";
import { buildApp, insertUser, ownerSql, repoRoot, startApi } from "./helpers.ts";

const ISSUER = "https://issuer.features.test";
const TOKEN = "tok-features";
const bearer = { Authorization: `Bearer ${TOKEN}` };

const required = {
  API_DATABASE_URL: "postgres://api_test:x@localhost:5432/whenture",
  OIDC_ISSUER: DEV_ISSUER,
  OIDC_AUDIENCE: DEV_AUDIENCE,
};

const owner = ownerSql(inject("db").ownerUrl);
let db: Db;
let userId: string;

beforeAll(async () => {
  db = createDb(inject("db").apiUrl, { role: "api", max: 2 });
  userId = await insertUser(owner, { issuer: ISSUER, subject: "sub-features" });
});

afterAll(async () => {
  await owner`DELETE FROM app.app_user WHERE id = ${userId}`;
  await owner.end();
  await db.$client.end();
});

/** Validates `vars` the way startup does; throws instead of exiting on a refused environment. */
function envOf(vars: Record<string, string>): { env: ApiEnv; logs: string[] } {
  const logs: string[] = [];
  const env = loadApiEnv({
    env: { ...required, ...vars },
    log: (line) => logs.push(line),
    exit: () => {
      throw new Error(`refused: ${logs.join("\n")}`);
    },
  });
  return { env, logs };
}

/** The app as startup would build it from `vars`, with the test-only route behind each flag. */
function appFrom(vars: Record<string, string>, profile: Profile): ApiApp {
  const { env } = envOf(vars);
  return buildApp(
    {
      db,
      identity: new FakeIdentity([
        [TOKEN, { issuer: ISSUER, subject: "sub-features", email: null }],
      ]),
      profile,
      features: featuresOf(env),
    },
    { featureRoutes: testFeatureRoutes },
  ).app;
}

/** Paths in the document this app serves; none when it serves no document (home, no flag on). */
async function documentPaths(app: ApiApp): Promise<string[]> {
  const res = await app.request(OPENAPI_PATH);
  if (res.status === 404) {
    expect(res.headers.get("Content-Type")).toBe("application/problem+json");
    return [];
  }
  expect(res.status).toBe(200);
  return Object.keys(((await res.json()) as { paths?: object }).paths ?? {});
}

/** Whether the flag's route answers (200) or is unmounted (404 problem), and if it is documented. */
async function routeState(app: ApiApp, flag: FeatureFlag) {
  const res = await app.request(testFeaturePath(flag), { headers: bearer });
  if (res.status === 404) {
    expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  } else {
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ flag });
  }
  return {
    mounted: res.status === 200,
    documented: (await documentPaths(app)).includes(testFeaturePath(flag)),
  };
}

const PROFILES: Profile[] = ["home", "cloud"];

describe.each(FEATURE_FLAGS)("feature flags: %s", (flag) => {
  const name = FEATURE_ENV[flag];

  it.each(PROFILES)(
    `unset and false leave its route unmounted (404) and absent from the served OpenAPI document (%s)`,
    async (profile) => {
      for (const vars of [{}, { [name]: "false" }]) {
        expect(featuresOf(envOf(vars).env)[flag]).toBe(false);
        expect(await routeState(appFrom(vars, profile), flag)).toEqual({
          mounted: false,
          documented: false,
        });
      }
    },
  );

  it.each(PROFILES)(
    "true mounts its route and includes it in the served document (%s)",
    async (profile) => {
      expect(await routeState(appFrom({ [name]: "true" }, profile), flag)).toEqual({
        mounted: true,
        documented: true,
      });
    },
  );

  it.each(["TRUE", "True", "1", "yes", "on", "", " true"])(
    "the value %j prevents startup",
    (value) => {
      expect(() => envOf({ [name]: value })).toThrow(new RegExp(`^refused: [^]*  ${name}: `));
    },
  );

  it("enabling one flag leaves the other two disabled", async () => {
    const features: FeatureFlags = featuresOf(envOf({ [name]: "true" }).env);
    expect(features).toEqual(Object.fromEntries(FEATURE_FLAGS.map((f) => [f, f === flag])));
    const app = appFrom({ [name]: "true" }, "cloud");
    for (const other of FEATURE_FLAGS.filter((f) => f !== flag)) {
      expect(await routeState(app, other)).toEqual({ mounted: false, documented: false });
    }
    expect(await routeState(app, flag)).toEqual({ mounted: true, documented: true });
  });
});

describe("feature flags at startup", () => {
  it.each(FEATURE_FLAGS.map((flag) => FEATURE_ENV[flag]))(
    "%s=yes stops the API before it listens; true and false listen",
    async (name) => {
      const bad = await startApi(inject("db").apiUrl, { [name]: "yes" });
      expect(bad.listening).toBe(false);
      expect(bad.code).toBe(1);
      expect(bad.stderr).toContain(`${name}: must be "true" or "false"`);
      for (const value of ["true", "false"]) {
        expect((await startApi(inject("db").apiUrl, { [name]: value })).listening, value).toBe(
          true,
        );
      }
    },
    60_000,
  );

  it("no production feature uses a flag yet, and the committed openapi.json is unchanged by the flags", () => {
    expect(FEATURE_ROUTES).toEqual({});
    const committed = readFileSync(join(repoRoot, "packages/contracts/openapi.json"), "utf8");
    expect(generateOpenApi()).toBe(committed);
  });
});
