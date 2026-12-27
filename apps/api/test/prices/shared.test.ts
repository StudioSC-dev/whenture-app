import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MonthResponse, type Problem, YearResponse } from "@whenture/contracts";
import { createDb } from "@whenture/db";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import { apiDir } from "../helpers.ts";
import {
  CACHE_CONTROL,
  getJson,
  type PricesFixture,
  pricesFixture,
  WEAK_ETAG,
} from "./fixtures.ts";

let fx: PricesFixture;

beforeAll(async () => {
  fx = await pricesFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

afterAll(async () => {
  await fx.close();
});

/** One destination with a score and one route with a quote, for the whole-route scenarios. */
async function seedBoth() {
  const destinationId = await fx.destination({ name: "Shared Shore" });
  await fx.score({ destinationId, month: "2027-02", score: "good" });
  const routeId = await fx.route({ destinationId });
  await fx.quote({ routeId, date: "2027-02-10", filter: "cheapest", priceMinor: 1_234_500 });
  await fx.quote({ routeId, date: "2027-02-10", filter: "preferred", priceMinor: 1_456_700 });
  return {
    destinationId,
    routeId,
    yearPath: "/v1/year?from=2027-02",
    monthPath: `/v1/destinations/${destinationId}/month?month=2027-02&cabin=economy&origin=MNL`,
  };
}

const VALID_ID = "0195f3a0-0000-7000-8000-000000000b01";

describe("invalid-parameters", () => {
  it.each([
    {
      route: "month",
      field: "month",
      path: `/v1/destinations/${VALID_ID}/month?month=2027-13&cabin=economy&origin=MNL`,
    },
    {
      route: "month",
      field: "cabin",
      path: `/v1/destinations/${VALID_ID}/month?month=2027-02&cabin=steerage&origin=MNL`,
    },
    {
      route: "month",
      field: "destinationId",
      path: "/v1/destinations/not-a-uuid/month?month=2027-02&cabin=economy&origin=MNL",
    },
    { route: "year", field: "from", path: "/v1/year?from=2027-13" },
    { route: "year", field: "local", path: "/v1/year?from=2027-02&local=maybe" },
  ])("$route view: $field", async ({ path, field }) => {
    const { app } = fx.app();
    const { res, body } = await getJson(app, path);
    expect(res.status).toBe(400);
    expect(res.headers.get("Content-Type")).toBe("application/problem+json");
    const problem = body as Problem;
    expect(problem.code).toBe("invalid_request");
    expect(problem.detail).toContain(field);
  });
});

describe("etag-roundtrip", () => {
  it.each(["year", "month"] as const)("%s view", async (route) => {
    const seeded = await seedBoth();
    const path = route === "year" ? seeded.yearPath : seeded.monthPath;
    const { app } = fx.app();

    const first = await getJson(app, path);
    expect(first.res.status).toBe(200);
    const tag = first.res.headers.get("ETag") ?? "";
    expect(tag).toMatch(WEAK_ETAG);
    expect(first.res.headers.get("Cache-Control")).toBe(CACHE_CONTROL);

    const repeat = await getJson(app, path, { "If-None-Match": tag });
    expect(repeat.res.status).toBe(304);
    expect(repeat.text).toBe("");
    expect(repeat.res.headers.get("ETag")).toBe(tag);

    if (route === "year") {
      await fx.owner`
        UPDATE prices.window_score SET score = 'avoid'
        WHERE destination_id = ${seeded.destinationId} AND month = '2027-02-01'`;
    } else {
      await fx.owner`
        UPDATE prices.flight_price_latest SET price_minor = 1100000
        WHERE route_id = ${seeded.routeId} AND filter = 'cheapest' AND depart_date = '2027-02-10'`;
    }

    const changed = await getJson(app, path, { "If-None-Match": tag });
    expect(changed.res.status).toBe(200);
    const newTag = changed.res.headers.get("ETag") ?? "";
    expect(newTag).toMatch(WEAK_ETAG);
    expect(newTag).not.toBe(tag);
    expect(changed.res.headers.get("Cache-Control")).toBe(CACHE_CONTROL);
    if (route === "year") {
      const body = changed.body as YearResponse;
      const cell = body.destinations.find((d) => d.id === seeded.destinationId)?.months[0];
      expect(cell?.score).toBe("avoid");
    } else {
      const body = changed.body as MonthResponse;
      expect(body.days.find((d) => d.date === "2027-02-10")?.cheapest?.priceMinor).toBe(1_100_000);
    }
  });
});

describe("one-screen-query", () => {
  it.each(["year", "month"] as const)("%s view", async (route) => {
    const seeded = await seedBoth();
    const statements: string[] = [];
    const counted = createDb(inject("db").apiUrl, {
      role: "api",
      max: 1,
      onQuery: (text) => statements.push(text),
    });
    try {
      const { app } = fx.app({ db: counted });
      // Warm the connection first, so postgres.js fetching types on connect is not counted.
      await counted.$client`SELECT 1`;
      statements.length = 0;
      const { res } = await getJson(app, route === "year" ? seeded.yearPath : seeded.monthPath);
      expect(res.status).toBe(200);
      const identity = statements.filter((text) => text.includes("user_identity"));
      const screen = statements.filter((text) => !text.includes("user_identity"));
      expect(identity).toHaveLength(1);
      expect(screen).toHaveLength(1);
      expect(screen[0]).toContain(route === "year" ? "window_score" : "flight_price_latest");
    } finally {
      await counted.$client.end();
    }
  });
});

it("prices-import-boundary", () => {
  const forbidden = /["'](drizzle-orm|postgres|@whenture\/adapters)(\/[^"']*)?["']/;
  for (const file of ["handlers.ts", "service.ts"]) {
    const text = readFileSync(join(apiDir, "src/features/prices", file), "utf8");
    expect(text, file).toMatch(/\bimport\b/);
    expect(text, `${file} imports a database or adapter module`).not.toMatch(forbidden);
  }
});

it("responses-parse-with-contracts", async () => {
  const seeded = await seedBoth();
  const { app } = fx.app();

  const year = await getJson(app, seeded.yearPath);
  expect(year.res.status).toBe(200);
  const yearParsed = YearResponse.parse(year.body);
  expect(yearParsed).toEqual(year.body);
  expect(yearParsed.destinations.some((d) => d.months.some((m) => m.score !== null))).toBe(true);

  const month = await getJson(app, seeded.monthPath);
  expect(month.res.status).toBe(200);
  const monthParsed = MonthResponse.parse(month.body);
  expect(monthParsed).toEqual(month.body);
  expect(monthParsed.days.some((d) => d.cheapest !== null && d.preferred !== null)).toBe(true);
});

describe("routes-require-auth", () => {
  it.each([
    { route: "year", path: "/v1/year?from=2027-02" },
    {
      route: "month",
      path: `/v1/destinations/${VALID_ID}/month?month=2027-02&cabin=economy&origin=MNL`,
    },
  ])("$route view", async ({ path }) => {
    const { app } = fx.app();
    const res = await app.request(path);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(((await res.json()) as Problem).code).toBe("unauthenticated");
  });
});
