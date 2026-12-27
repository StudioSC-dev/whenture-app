import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { FakeFlightSchedules } from "@whenture/ports/fakes";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DEV_ISSUER } from "../../dev/issuer.ts";
import { insertUser, ownerSql, type RunningApi, runApi } from "../helpers.ts";
import { newId, newKey } from "../trips/harness.ts";

/* STU-951 AC10: the real main.ts, started with its own environment, serves flight lookups. */

const D = "2027-02-17";
const KEY = "made-up-started-key-93b0c4";
const owner = ownerSql(inject("db").ownerUrl);
const subject = `sub-flights-${newId()}`;
let userId: string;

beforeAll(async () => {
  userId = await insertUser(owner, { issuer: DEV_ISSUER, subject });
});

afterAll(async () => {
  await owner`DELETE FROM app.app_user WHERE id = ${userId}`;
  await owner`DELETE FROM app.flight_source_call`;
  await owner.end();
});

/** Queues a lookup through `api` and polls it until it has finished. */
async function lookUp(api: RunningApi, flightNumber: string): Promise<Record<string, unknown>> {
  const bearer = await api.bearer(subject);
  const id = newId();
  const queued = await fetch(`${api.base}/v1/flight-lookups`, {
    method: "POST",
    headers: { ...bearer, "Content-Type": "application/json", "Idempotency-Key": newKey() },
    body: JSON.stringify({ id, flightNumber, date: D }),
  });
  expect(queued.status).toBe(202);
  for (let poll = 0; poll < 20; poll++) {
    const res = await fetch(`${api.base}/v1/flight-lookups/${id}`, { headers: bearer });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    if (body.status === "done" || body.status === "failed") return body;
  }
  throw new Error("the lookup did not finish");
}

describe("the started API", () => {
  it("the started API serves the fake, and with aerodatabox sends the configured request to a local server", async () => {
    await owner`DELETE FROM app.flight_source_call`;
    const fake = await runApi(inject("db").apiUrl, { FLIGHTS_PROVIDER: "fake" });
    try {
      expect(fake.listening).toMatchObject({ msg: "listening", flights: "fake" });
      const body = await lookUp(fake, "ZZ428");
      expect(body).toMatchObject({
        status: "done",
        attribution: "Flight data by a test source",
        attributionUrl: "https://flights.example/",
        busyToday: false,
      });
      expect(body.legs).toEqual(await new FakeFlightSchedules().legs("ZZ428", D));
    } finally {
      await fake.stop();
    }

    const seen: { url: string; method: string; headers: IncomingMessage["headers"] }[] = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url ?? "", method: req.method ?? "", headers: req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            departure: {
              airport: { iata: "MNL", name: "Manila Ninoy Aquino", timeZone: "Asia/Manila" },
              scheduledTime: { utc: "2027-02-17 15:50Z", local: "2027-02-17 23:50+08:00" },
              terminal: "3",
              quality: ["Basic"],
            },
            arrival: {
              airport: { iata: "HND", name: "Tokyo Haneda", timeZone: "Asia/Tokyo" },
              scheduledTime: { utc: "2027-02-17 20:10Z", local: "2027-02-18 05:10+09:00" },
              terminal: "2",
              quality: ["Basic"],
            },
            number: "ZZ 428",
            status: "Expected",
            codeshareStatus: "IsOperator",
            isCargo: false,
            lastUpdatedUtc: "2026-10-15 01:00Z",
          },
        ]),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const real = await runApi(inject("db").apiUrl, {
      FLIGHTS_PROVIDER: "aerodatabox",
      AERODATABOX_RAPIDAPI_KEY: KEY,
      AERODATABOX_BASE_URL: `http://${host}`,
    });
    try {
      expect(real.listening).toMatchObject({ flights: "aerodatabox" });
      const body = await lookUp(real, "ZZ428");
      expect(body).toMatchObject({
        status: "done",
        attribution: "Flight data by AeroDataBox",
        attributionUrl: "https://aerodatabox.com/",
      });
      expect(body.legs).toEqual(await new FakeFlightSchedules().legs("ZZ428", D));
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ method: "GET", url: `/flights/number/ZZ428/${D}` });
      expect(seen[0]?.headers["x-rapidapi-key"]).toBe(KEY);
      expect(seen[0]?.headers["x-rapidapi-host"]).toBe(host);
    } finally {
      await real.stop();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }, 60_000);
  it("the started API takes both caps from its environment", async () => {
    await owner`DELETE FROM app.flight_source_call`;
    const api = await runApi(inject("db").apiUrl, {
      FLIGHTS_PROVIDER: "fake",
      FLIGHT_LOOKUPS_SOFT_DAILY: "1",
      FLIGHT_LOOKUPS_HARD_WEEKLY: "2",
    });
    try {
      const outcomes = [];
      for (let i = 0; i < 3; i++) {
        const { status, reason, busyToday } = await lookUp(api, "ZZ428");
        outcomes.push({ status, reason, busyToday });
      }
      // Defaults of 10 and 35 would give three done lookups, none of them busy.
      expect(outcomes).toEqual([
        { status: "done", reason: undefined, busyToday: false },
        { status: "done", reason: undefined, busyToday: true },
        { status: "failed", reason: "limit_reached", busyToday: true },
      ]);
    } finally {
      await api.stop();
    }
  }, 60_000);
});
