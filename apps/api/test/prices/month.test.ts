import type { MonthResponse, Problem } from "@whenture/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getJson, type PricesFixture, pricesFixture } from "./fixtures.ts";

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

const UNKNOWN_DESTINATION = "0195f3a0-0000-7000-8000-00000000dead";

async function month(destinationId: string, query = "month=2027-02&cabin=economy&origin=MNL") {
  const { app } = fx.app();
  const got = await getJson(app, `/v1/destinations/${destinationId}/month?${query}`);
  return { res: got.res, text: got.text, body: got.body as MonthResponse };
}

const day = (body: MonthResponse, date: string) => body.days.find((d) => d.date === date);

it("month-view-days-and-filters", async () => {
  const dest = await fx.destination({ name: "Tokyo Test" });
  const route = await fx.route({ destinationId: dest });
  await fx.quote({
    routeId: route,
    date: "2027-02-01",
    filter: "preferred",
    priceMinor: 2_150_000,
  });
  await fx.quote({ routeId: route, date: "2027-02-01", filter: "cheapest", priceMinor: 1_830_000 });
  await fx.quote({
    routeId: route,
    date: "2027-02-14",
    filter: "preferred",
    priceMinor: 2_400_000,
  });
  await fx.quote({ routeId: route, date: "2027-02-14", filter: "cheapest", priceMinor: 1_990_000 });
  await fx.quote({ routeId: route, date: "2027-02-20", filter: "cheapest", priceMinor: 1_750_000 });
  // Outside February: never returned.
  await fx.quote({ routeId: route, date: "2027-01-31", filter: "cheapest", priceMinor: 1_000_000 });
  await fx.quote({ routeId: route, date: "2027-03-01", filter: "cheapest", priceMinor: 1_000_000 });

  const { res, body } = await month(dest);
  expect(res.status).toBe(200);
  expect(body).toMatchObject({ destinationId: dest, origin: "MNL", month: "2027-02" });
  expect(body.cabin).toBe("economy");
  expect(body.days).toHaveLength(28);
  expect(body.days[0]?.date).toBe("2027-02-01");
  expect(body.days[27]?.date).toBe("2027-02-28");
  expect(body.days.map((d) => d.date)).toEqual(
    Array.from({ length: 28 }, (_, i) => `2027-02-${String(i + 1).padStart(2, "0")}`),
  );

  for (const date of ["2027-02-01", "2027-02-14"]) {
    expect(day(body, date)?.preferred).not.toBeNull();
    expect(day(body, date)?.cheapest).not.toBeNull();
  }
  expect(day(body, "2027-02-01")?.preferred?.priceMinor).toBe(2_150_000);
  expect(day(body, "2027-02-01")?.cheapest?.priceMinor).toBe(1_830_000);
  expect(day(body, "2027-02-20")?.preferred).toBeNull();
  expect(day(body, "2027-02-20")?.cheapest?.priceMinor).toBe(1_750_000);
  const unseeded = body.days.filter(
    (d) => !["2027-02-01", "2027-02-14", "2027-02-20"].includes(d.date),
  );
  expect(unseeded).toHaveLength(25);
  for (const d of unseeded) expect(d).toEqual({ date: d.date, preferred: null, cheapest: null });

  const leap = await month(dest, "month=2028-02&cabin=economy&origin=MNL");
  expect(leap.body.days).toHaveLength(29);
});

it("month-view-quote-values", async () => {
  const dest = await fx.destination({ name: "Seoul Test" });
  const route = await fx.route({ destinationId: dest });
  await fx.quote({
    routeId: route,
    date: "2027-02-10",
    filter: "preferred",
    priceMinor: 2_345_678,
    currency: "PHP",
    nights: 5,
    observedAt: "2026-11-15T01:02:03.456Z",
  });
  await fx.quote({
    routeId: route,
    date: "2027-02-10",
    filter: "cheapest",
    priceMinor: 41_230,
    currency: "JPY",
    nights: null,
    observedAt: "2026-11-16T23:59:58.007Z",
  });
  // A large but safe price stays exact.
  await fx.quote({
    routeId: route,
    date: "2027-02-11",
    filter: "cheapest",
    priceMinor: 9_007_199_254_740_991n,
  });

  const { res, text } = await month(dest);
  expect(res.status).toBe(200);
  const parsed = JSON.parse(text) as MonthResponse;
  const tenth = day(parsed, "2027-02-10");
  expect(typeof tenth?.preferred?.priceMinor).toBe("number");
  expect(typeof tenth?.cheapest?.priceMinor).toBe("number");
  expect(tenth?.preferred).toEqual({
    priceMinor: 2_345_678,
    currency: "PHP",
    nights: 5,
    observedAt: "2026-11-15T01:02:03.456Z",
  });
  expect(tenth?.cheapest).toEqual({
    priceMinor: 41_230,
    currency: "JPY",
    nights: null,
    observedAt: "2026-11-16T23:59:58.007Z",
  });
  expect(day(parsed, "2027-02-11")?.cheapest?.priceMinor).toBe(Number.MAX_SAFE_INTEGER);
  expect(text).toContain('"priceMinor":2345678');
  expect(text).toContain('"priceMinor":9007199254740991');
});

interface RouteCase {
  name: string;
  run(): Promise<void>;
}

async function expectNotFound(destinationId: string, query?: string) {
  const { res, body } = await month(destinationId, query);
  expect(res.status).toBe(404);
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  expect((body as unknown as Problem).code).toBe("not_found");
}

const ROUTE_LOW = "0195f3a0-0000-7000-8000-000000000a01";
const ROUTE_HIGH = "0195f3a0-0000-7000-8000-000000000a02";

const routeCases: RouteCase[] = [
  {
    name: "404 for an unknown destination",
    run: () => expectNotFound(UNKNOWN_DESTINATION),
  },
  {
    name: "404 for a destination with no active route",
    run: async () => {
      const dest = await fx.destination({ name: "Inactive Only" });
      const route = await fx.route({ destinationId: dest, active: false });
      await fx.quote({ routeId: route, date: "2027-02-03", filter: "cheapest", priceMinor: 100 });
      await expectNotFound(dest);
      const bare = await fx.destination({ name: "No Routes" });
      await expectNotFound(bare);
    },
  },
  {
    name: "404 for a cabin the route does not include",
    run: async () => {
      const dest = await fx.destination({ name: "Economy Only" });
      await fx.route({ destinationId: dest, cabins: ["economy"] });
      await expectNotFound(dest, "month=2027-02&cabin=business&origin=MNL");
    },
  },
  {
    name: "two active routes: the one that includes the cabin is used",
    run: async () => {
      const dest = await fx.destination({ name: "Two Routes" });
      const economy = await fx.route({ destinationId: dest, cabins: ["economy"], priority: 1 });
      const business = await fx.route({ destinationId: dest, cabins: ["business"], priority: 9 });
      await fx.quote({ routeId: economy, date: "2027-02-05", filter: "cheapest", priceMinor: 111 });
      await fx.quote({
        routeId: business,
        cabin: "business",
        date: "2027-02-05",
        filter: "cheapest",
        priceMinor: 999,
      });
      const { res, body } = await month(dest, "month=2027-02&cabin=business&origin=MNL");
      expect(res.status).toBe(200);
      expect(day(body, "2027-02-05")?.cheapest?.priceMinor).toBe(999);
    },
  },
  {
    name: "a stored quote whose filter the route no longer collects is null",
    run: async () => {
      const dest = await fx.destination({ name: "Cheapest Only" });
      const route = await fx.route({ destinationId: dest, filters: ["cheapest"] });
      await fx.quote({ routeId: route, date: "2027-02-07", filter: "preferred", priceMinor: 500 });
      await fx.quote({ routeId: route, date: "2027-02-07", filter: "cheapest", priceMinor: 400 });
      await fx.quote({ routeId: route, date: "2027-02-08", filter: "preferred", priceMinor: 600 });
      const { res, body } = await month(dest);
      expect(res.status).toBe(200);
      expect(day(body, "2027-02-07")?.preferred).toBeNull();
      expect(day(body, "2027-02-07")?.cheapest?.priceMinor).toBe(400);
      expect(day(body, "2027-02-08")).toEqual({
        date: "2027-02-08",
        preferred: null,
        cheapest: null,
      });
    },
  },
  {
    name: "two routes with the cabin: lowest priority wins",
    run: async () => {
      const dest = await fx.destination({ name: "Priority Pick" });
      const second = await fx.route({ destinationId: dest, id: ROUTE_LOW, priority: 7 });
      const first = await fx.route({ destinationId: dest, id: ROUTE_HIGH, priority: 2 });
      await fx.quote({ routeId: second, date: "2027-02-09", filter: "cheapest", priceMinor: 700 });
      await fx.quote({ routeId: first, date: "2027-02-09", filter: "cheapest", priceMinor: 200 });
      const { body } = await month(dest);
      expect(day(body, "2027-02-09")?.cheapest?.priceMinor).toBe(200);
    },
  },
  {
    name: "two routes with the cabin and the same priority: lowest id wins",
    run: async () => {
      const dest = await fx.destination({ name: "Id Pick" });
      const high = await fx.route({ destinationId: dest, id: ROUTE_HIGH, priority: 3 });
      const low = await fx.route({ destinationId: dest, id: ROUTE_LOW, priority: 3 });
      await fx.quote({ routeId: high, date: "2027-02-09", filter: "cheapest", priceMinor: 820 });
      await fx.quote({ routeId: low, date: "2027-02-09", filter: "cheapest", priceMinor: 810 });
      const { body } = await month(dest);
      expect(day(body, "2027-02-09")?.cheapest?.priceMinor).toBe(810);
    },
  },
  {
    name: "an inactive route is never used, even with a better priority",
    run: async () => {
      const dest = await fx.destination({ name: "Inactive Better" });
      const inactive = await fx.route({ destinationId: dest, priority: 1, active: false });
      const active = await fx.route({ destinationId: dest, priority: 9 });
      await fx.quote({ routeId: inactive, date: "2027-02-12", filter: "cheapest", priceMinor: 1 });
      await fx.quote({ routeId: active, date: "2027-02-12", filter: "cheapest", priceMinor: 900 });
      const { body } = await month(dest);
      expect(day(body, "2027-02-12")?.cheapest?.priceMinor).toBe(900);
    },
  },
  {
    name: "a route with no quotes in the month: 200, every date, both filters null",
    run: async () => {
      const dest = await fx.destination({ name: "Quiet Month" });
      const route = await fx.route({ destinationId: dest });
      await fx.quote({ routeId: route, date: "2027-03-02", filter: "cheapest", priceMinor: 300 });
      const { res, body } = await month(dest);
      expect(res.status).toBe(200);
      expect(body.days).toHaveLength(28);
      for (const d of body.days)
        expect(d).toEqual({ date: d.date, preferred: null, cheapest: null });
    },
  },
  {
    name: "routes from two origins: only the requested origin supplies quotes",
    run: async () => {
      const dest = await fx.destination({ name: "Two Origins" });
      const mnl = await fx.route({ destinationId: dest, origin: "MNL", priority: 5 });
      const ceb = await fx.route({ destinationId: dest, origin: "CEB", priority: 1 });
      await fx.quote({ routeId: mnl, date: "2027-02-15", filter: "cheapest", priceMinor: 1500 });
      await fx.quote({ routeId: ceb, date: "2027-02-15", filter: "cheapest", priceMinor: 2500 });
      await fx.quote({ routeId: ceb, date: "2027-02-16", filter: "cheapest", priceMinor: 2600 });
      const fromMnl = await month(dest, "month=2027-02&cabin=economy&origin=MNL");
      expect(fromMnl.body.origin).toBe("MNL");
      expect(day(fromMnl.body, "2027-02-15")?.cheapest?.priceMinor).toBe(1500);
      expect(day(fromMnl.body, "2027-02-16")?.cheapest).toBeNull();
      const fromCeb = await month(dest, "month=2027-02&cabin=economy&origin=CEB");
      expect(fromCeb.body.origin).toBe("CEB");
      expect(day(fromCeb.body, "2027-02-15")?.cheapest?.priceMinor).toBe(2500);
    },
  },
  {
    name: "404 when only another origin has a matching active route",
    run: async () => {
      const dest = await fx.destination({ name: "Cebu Only" });
      const ceb = await fx.route({ destinationId: dest, origin: "CEB" });
      await fx.quote({ routeId: ceb, date: "2027-02-15", filter: "cheapest", priceMinor: 2500 });
      await expectNotFound(dest, "month=2027-02&cabin=economy&origin=MNL");
    },
  },
];

describe("month-view-route-resolution", () => {
  it.each(routeCases)("$name", async ({ run }) => {
    await run();
  });
});

it("unsafe-price-is-500", async () => {
  const dest = await fx.destination({ name: "Overflow Test" });
  const route = await fx.route({ destinationId: dest });
  await fx.quote({
    routeId: route,
    date: "2027-02-04",
    filter: "cheapest",
    priceMinor: 9_007_199_254_740_993n,
  });
  const { app, logs } = fx.app();
  const { res, text, body } = await getJson(
    app,
    `/v1/destinations/${dest}/month?month=2027-02&cabin=economy&origin=MNL`,
  );
  expect(res.status).toBe(500);
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  expect((body as Problem).code).toBe("internal");
  expect(text).not.toContain("900719925474099");
  expect(text).not.toContain("safe integer");
  expect(logs.lines().some((line) => line.level === 50)).toBe(true);
});
