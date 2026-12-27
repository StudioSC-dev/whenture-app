import type { YearResponse } from "@whenture/contracts";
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

const REASONS = [
  { text: "Fares sit below the usual range", kind: "price" },
  { text: "Dry season", kind: "season" },
  { text: "A long weekend falls in the month", kind: "holiday" },
];

async function year(query: string, now?: Date) {
  const { app, logs } = fx.app(now ? { now } : {});
  const { res, body } = await getJson(app, `/v1/year${query}`);
  return { res, body: body as YearResponse, logs };
}

const warnLines = (logs: { lines(): Record<string, unknown>[] }) =>
  logs.lines().filter((line) => line.level === 40);

it("year-view-scores-and-local", async () => {
  const bravo = await fx.destination({ name: "Bravo Hills" });
  const alpha = await fx.destination({ name: "Alpha Bay" });
  const local = await fx.destination({ name: "Charlie Point", isLocal: true });
  const bare = await fx.destination({ name: "Delta Cove" });
  await fx.score({ destinationId: alpha, month: "2027-01", score: "good", reasons: REASONS });
  await fx.score({ destinationId: alpha, month: "2027-04", score: "avoid", historyDays: 30 });
  await fx.score({ destinationId: bravo, month: "2027-12", score: "ok" });
  await fx.score({ destinationId: local, month: "2027-02", score: "good" });

  const { res, body, logs } = await year("?from=2027-01&local=false");
  expect(res.status).toBe(200);
  expect(body.from).toBe("2027-01");
  expect(body.months).toEqual([
    "2027-01",
    "2027-02",
    "2027-03",
    "2027-04",
    "2027-05",
    "2027-06",
    "2027-07",
    "2027-08",
    "2027-09",
    "2027-10",
    "2027-11",
    "2027-12",
  ]);
  expect(body.destinations.map((d) => d.name)).toEqual(["Alpha Bay", "Bravo Hills", "Delta Cove"]);
  expect(body.destinations.map((d) => d.id)).toEqual([alpha, bravo, bare]);
  for (const destination of body.destinations) {
    expect(destination.months.map((m) => m.month)).toEqual(body.months);
    expect(destination.isLocal).toBe(false);
    expect(destination.country).toBe("Testland");
  }

  const [alphaView, bravoView, bareView] = body.destinations;
  expect(alphaView?.months[0]).toEqual({
    month: "2027-01",
    score: "good",
    earlyEstimate: false,
    reasons: REASONS,
  });
  expect(alphaView?.months[3]).toMatchObject({
    month: "2027-04",
    score: "avoid",
    earlyEstimate: true,
  });
  expect(bravoView?.months[11]).toMatchObject({ month: "2027-12", score: "ok" });

  const missing = { score: null, earlyEstimate: false, reasons: [] };
  const seeded = new Set(["Alpha Bay/2027-01", "Alpha Bay/2027-04", "Bravo Hills/2027-12"]);
  for (const destination of body.destinations) {
    for (const cell of destination.months) {
      if (seeded.has(`${destination.name}/${cell.month}`)) continue;
      expect(cell, `${destination.name} ${cell.month}`).toEqual({ month: cell.month, ...missing });
    }
  }
  expect(bareView?.months).toHaveLength(12);
  expect(warnLines(logs)).toEqual([]);

  const omitted = await year("?from=2027-01");
  expect(omitted.body.destinations.map((d) => d.id)).toEqual([alpha, bravo, bare]);

  const withLocal = await year("?from=2027-01&local=true");
  expect(withLocal.res.status).toBe(200);
  expect(withLocal.body.destinations.map((d) => d.name)).toEqual([
    "Alpha Bay",
    "Bravo Hills",
    "Charlie Point",
    "Delta Cove",
  ]);
  const localView = withLocal.body.destinations[2];
  expect(localView?.isLocal).toBe(true);
  expect(localView?.months).toHaveLength(12);
  expect(localView?.months[1]).toMatchObject({ month: "2027-02", score: "good" });
});

describe("early-estimate-threshold", () => {
  it.each([
    { historyDays: 59, earlyEstimate: true },
    { historyDays: 60, earlyEstimate: false },
    { historyDays: 61, earlyEstimate: false },
  ])("history_days $historyDays gives earlyEstimate $earlyEstimate", async (c) => {
    const id = await fx.destination({ name: "Threshold Town" });
    await fx.score({ destinationId: id, month: "2027-03", historyDays: c.historyDays });
    const { body } = await year("?from=2027-03");
    const cell = body.destinations.find((d) => d.id === id)?.months[0];
    expect(cell).toMatchObject({ month: "2027-03", score: "good", earlyEstimate: c.earlyEstimate });
  });
});

it("year-view-year-boundary", async () => {
  const id = await fx.destination({ name: "Boundary Bay" });
  await fx.score({ destinationId: id, month: "2026-11", score: "avoid" });
  await fx.score({ destinationId: id, month: "2026-12", score: "good" });
  await fx.score({ destinationId: id, month: "2027-01", score: "ok" });
  await fx.score({ destinationId: id, month: "2027-11", score: "avoid" });
  await fx.score({ destinationId: id, month: "2027-12", score: "good" });

  const { res, body } = await year("?from=2026-12");
  expect(res.status).toBe(200);
  expect(body.from).toBe("2026-12");
  const expected = [
    "2026-12",
    "2027-01",
    "2027-02",
    "2027-03",
    "2027-04",
    "2027-05",
    "2027-06",
    "2027-07",
    "2027-08",
    "2027-09",
    "2027-10",
    "2027-11",
  ];
  expect(body.months).toEqual(expected);
  const months = body.destinations.find((d) => d.id === id)?.months ?? [];
  expect(months.map((m) => m.month)).toEqual(expected);
  expect(months.map((m) => m.score)).toEqual([
    "good",
    "ok",
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    "avoid",
  ]);
});

it("default-from-manila-month", async () => {
  const id = await fx.destination({ name: "Newyear Isle" });
  await fx.score({ destinationId: id, month: "2027-01", score: "ok" });
  await fx.score({ destinationId: id, month: "2026-12", score: "avoid" });

  // 17:00 UTC on 31 December is 01:00 on 1 January in Manila.
  const { res, body } = await year("", new Date("2026-12-31T17:00:00Z"));
  expect(res.status).toBe(200);
  expect(body.from).toBe("2027-01");
  expect(body.months[0]).toBe("2027-01");
  expect(body.months[11]).toBe("2027-12");
  expect(body.destinations.find((d) => d.id === id)?.months[0]).toMatchObject({
    month: "2027-01",
    score: "ok",
  });

  // One hour earlier it is still December in Manila.
  const before = await year("", new Date("2026-12-31T15:59:59Z"));
  expect(before.body.from).toBe("2026-12");
});

it("invalid-reasons-degrade", async () => {
  const id = await fx.destination({ name: "Reasonless Reef" });
  await fx.score({ destinationId: id, month: "2027-05", reasons: REASONS, reasonsVersion: 2 });
  await fx.score({
    destinationId: id,
    month: "2027-06",
    reasons: [{ text: 42, kind: "price" }],
  });
  await fx.score({ destinationId: id, month: "2027-07", reasons: { not: "an array" } });
  await fx.score({ destinationId: id, month: "2027-08", reasons: REASONS });

  const { app, logs } = fx.app();
  for (let request = 1; request <= 2; request++) {
    const { res, body } = await getJson(app, "/v1/year?from=2027-05");
    expect(res.status).toBe(200);
    const months = (body as YearResponse).destinations.find((d) => d.id === id)?.months ?? [];
    expect(months[0]).toMatchObject({ month: "2027-05", score: "good", reasons: [] });
    expect(months[1]).toMatchObject({ month: "2027-06", score: "good", reasons: [] });
    expect(months[2]).toMatchObject({ month: "2027-07", score: "good", reasons: [] });
    expect(months[3]).toMatchObject({ month: "2027-08", reasons: REASONS });
    expect(warnLines(logs)).toHaveLength(request);
  }
  const [warn] = warnLines(logs);
  expect(JSON.stringify(warn)).toContain(id);
  expect(JSON.stringify(warn)).not.toContain("from=");
});
