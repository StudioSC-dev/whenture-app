import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { FlightSchedulesError } from "@whenture/ports";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AERODATABOX_ATTRIBUTION,
  AERODATABOX_ATTRIBUTION_URL,
  AeroDataBoxFlightSchedules,
} from "../src/aerodatabox/index.ts";

/*
 * Every call goes to a local HTTP server; nothing reaches the real source. The answers are made-up
 * `ZZ` flights in the shape of the source's real answer.
 */

const KEY = "made-up-key-0f3c9a7e1b";

type Seen = { method: string; url: string; headers: IncomingMessage["headers"] };
type Reply = (res: ServerResponse) => void;

let server: Server;
let base: string;
const seen: Seen[] = [];
let reply: Reply = (res) => res.end();

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    reply(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  seen.length = 0;
  reply = (res) => res.end();
});

function json(body: unknown, status = 200): Reply {
  return (res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
}

function status(code: number, body = ""): Reply {
  return (res) => {
    res.writeHead(code);
    res.end(body);
  };
}

const adapter = (url = base) => new AeroDataBoxFlightSchedules({ key: KEY, baseUrl: url });

/** A side the way the source writes it when it knows the airport. */
function knownSide(
  iata: string,
  name: string,
  timeZone: string,
  local: string,
  terminal?: string,
): Record<string, unknown> {
  return {
    airport: {
      icao: "ZZZZ",
      iata,
      name,
      shortName: name,
      municipalityName: name,
      location: { lat: 1.5, lon: 2.5 },
      countryCode: "ZZ",
      timeZone,
    },
    scheduledTime: { utc: "2027-02-17 01:40Z", local },
    ...(terminal === undefined ? {} : { terminal }),
    quality: ["Basic"],
  };
}

/** One flight of the answer, with the fields we do not read. */
function flight(departure: unknown, arrival: unknown, number = "ZZ 500"): Record<string, unknown> {
  return {
    greatCircleDistance: { meter: 1, km: 1, mile: 1, nm: 1, feet: 1 },
    departure,
    arrival,
    lastUpdatedUtc: "2026-10-15 01:00Z",
    number,
    status: "Expected",
    codeshareStatus: "IsOperator",
    isCargo: false,
    aircraft: { model: "Test" },
    airline: { name: "Test Air", iata: "ZZ" },
  };
}

const complete = flight(
  knownSide("MNL", "Manila Ninoy Aquino", "Asia/Manila", "2027-02-17 09:40+08:00", "3"),
  knownSide("HKG", "Hong Kong Chek Lap Kok", "Asia/Hong_Kong", "2027-02-17 11:55+08:00", "1"),
);

async function failure(call: Promise<unknown>): Promise<FlightSchedulesError> {
  const error = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(FlightSchedulesError);
  return error as FlightSchedulesError;
}

describe("aerodatabox adapter", () => {
  it("one GET per call, with the key and the host as headers, by number and local date", async () => {
    reply = json([complete]);
    const flights = adapter();
    await flights.legs("ZZ500", "2027-02-17");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("GET");
    // No optional extras: no query string at all.
    expect(seen[0]?.url).toBe("/flights/number/ZZ500/2027-02-17");
    expect(seen[0]?.headers["x-rapidapi-key"]).toBe(KEY);
    expect(seen[0]?.headers["x-rapidapi-host"]).toBe(new URL(base).host);
    await flights.legs("ZZ428", "2027-03-01");
    expect(seen.map((s) => s.url)).toEqual([
      "/flights/number/ZZ500/2027-02-17",
      "/flights/number/ZZ428/2027-03-01",
    ]);
    // The default host is the gateway's, sent as the host header.
    const gateway = new AeroDataBoxFlightSchedules({
      key: KEY,
      fetch: async () => new Response("[]"),
    });
    expect(gateway.attribution).toBe(AERODATABOX_ATTRIBUTION);
    expect(AERODATABOX_ATTRIBUTION).toBe("Flight data by AeroDataBox");
    expect(gateway.attributionUrl).toBe(AERODATABOX_ATTRIBUTION_URL);
    expect(AERODATABOX_ATTRIBUTION_URL).toBe("https://aerodatabox.com/");
    const calls: [string, RequestInit | undefined][] = [];
    const recorded = new AeroDataBoxFlightSchedules({
      key: KEY,
      fetch: async (input, init) => {
        calls.push([String(input), init]);
        return new Response(JSON.stringify([complete]));
      },
    });
    await recorded.legs("ZZ500", "2027-02-17");
    expect(calls[0]?.[0]).toBe(
      "https://aerodatabox.p.rapidapi.com/flights/number/ZZ500/2027-02-17",
    );
    expect(calls[0]?.[1]?.headers).toMatchObject({
      "X-RapidAPI-Key": KEY,
      "X-RapidAPI-Host": "aerodatabox.p.rapidapi.com",
    });
  });

  it("a complete answer maps both sides", async () => {
    reply = json([complete]);
    expect(await adapter().legs("ZZ500", "2027-02-17")).toEqual([
      {
        departure: {
          airport: "MNL",
          airportName: "Manila Ninoy Aquino",
          date: "2027-02-17",
          time: "09:40",
          tz: "Asia/Manila",
          terminal: "3",
        },
        arrival: {
          airport: "HKG",
          airportName: "Hong Kong Chek Lap Kok",
          date: "2027-02-17",
          time: "11:55",
          tz: "Asia/Hong_Kong",
          terminal: "1",
        },
      },
    ]);
  });

  it("a side with only a city's name maps to nulls", async () => {
    reply = json([
      flight(
        { airport: { name: "Manila" }, quality: [] },
        knownSide("HKG", "Hong Kong Chek Lap Kok", "Asia/Hong_Kong", "2027-06-20 13:15+08:00", "1"),
        "ZZ 900",
      ),
    ]);
    const [leg] = await adapter().legs("ZZ900", "2027-06-20");
    expect(leg?.departure).toEqual({
      airport: null,
      airportName: null,
      date: null,
      time: null,
      tz: null,
      terminal: null,
    });
    expect(leg?.arrival).toEqual({
      airport: "HKG",
      airportName: "Hong Kong Chek Lap Kok",
      date: "2027-06-20",
      time: "13:15",
      tz: "Asia/Hong_Kong",
      terminal: "1",
    });
  });

  it("an overnight flight keeps its wall dates and times", async () => {
    reply = json([
      flight(
        knownSide("MNL", "Manila Ninoy Aquino", "Asia/Manila", "2027-02-17 23:50+08:00", "3"),
        knownSide("HND", "Tokyo Haneda", "Asia/Tokyo", "2027-02-18 05:10+09:00", "2"),
        "ZZ 428",
      ),
    ]);
    const [leg] = await adapter().legs("ZZ428", "2027-02-17");
    expect([leg?.departure.date, leg?.departure.time]).toEqual(["2027-02-17", "23:50"]);
    // Not converted by its offset: 05:10 at +09:00 stays 05:10 on the 18th.
    expect([leg?.arrival.date, leg?.arrival.time]).toEqual(["2027-02-18", "05:10"]);
  });

  it("every flight in the answer becomes a leg, in the answer's order", async () => {
    const at = (iata: string, local: string) =>
      knownSide(iata, `${iata} name`, "Asia/Tokyo", local);
    reply = json([
      flight(at("NRT", "2027-02-17 14:10+09:00"), at("HND", "2027-02-17 16:00+09:00")),
      flight(at("MNL", "2027-02-16 09:40+08:00"), at("NRT", "2027-02-16 14:45+09:00")),
      flight(at("HKG", "2027-02-17 08:00+08:00"), at("MNL", "2027-02-17 10:00+08:00")),
    ]);
    const legs = await adapter().legs("ZZ500", "2027-02-17");
    expect(legs.map((leg) => [leg.departure.airport, leg.arrival.airport])).toEqual([
      ["NRT", "HND"],
      ["MNL", "NRT"],
      ["HKG", "MNL"],
    ]);
  });

  it("a code in small letters is capitalised", async () => {
    reply = json([
      flight(
        knownSide("mnl", "Manila Ninoy Aquino", "Asia/Manila", "2027-02-17 09:40+08:00"),
        knownSide("Hkg", "Hong Kong Chek Lap Kok", "Asia/Hong_Kong", "2027-02-17 11:55+08:00"),
      ),
    ]);
    const [leg] = await adapter().legs("ZZ500", "2027-02-17");
    expect([leg?.departure.airport, leg?.arrival.airport]).toEqual(["MNL", "HKG"]);
    // Not three letters: no code, so no name either; the rest of the side stays.
    reply = json([
      flight(
        knownSide("MNLX", "Manila Ninoy Aquino", "Asia/Manila", "2027-02-17 09:40+08:00", "3"),
        { ...knownSide("HKG", "Hong Kong", "Asia/Hong_Kong", "not a time"), terminal: 1 },
      ),
    ]);
    const [odd] = await adapter().legs("ZZ500", "2027-02-17");
    expect(odd?.departure).toEqual({
      airport: null,
      airportName: null,
      date: "2027-02-17",
      time: "09:40",
      tz: "Asia/Manila",
      terminal: "3",
    });
    expect(odd?.arrival).toMatchObject({ airport: "HKG", date: null, time: null, terminal: null });
  });

  it("no content, a 404 and an empty list are not_found; a 400 is bad_request; a 429 is rate_limited; a 401, a 403, a 500, a refused connection, an unreadable body and a call cut off are unavailable", async () => {
    const cases: [string, Reply, string][] = [
      ["no content", status(204), "not_found"],
      ["a 404", status(404, '{"message":"no flight"}'), "not_found"],
      ["an empty list", json([]), "not_found"],
      ["a 400", status(400), "bad_request"],
      ["a 429", status(429), "rate_limited"],
      ["a 401", status(401), "unavailable"],
      ["a 403", status(403), "unavailable"],
      ["a 500", status(500), "unavailable"],
      ["an unreadable body", status(200, "{not json"), "unavailable"],
      ["a body that is not a list", json({ flights: [] }), "unavailable"],
    ];
    for (const [name, answer, reason] of cases) {
      reply = answer;
      expect((await failure(adapter().legs("ZZ500", "2027-02-17"))).reason, name).toBe(reason);
    }

    // A refused connection: a port nothing listens on.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const refused = await failure(adapter(`http://127.0.0.1:${port}`).legs("ZZ500", "2027-02-17"));
    expect(refused.reason).toBe("unavailable");

    // A call cut off: the source never answers, and the caller's signal aborts.
    reply = () => undefined;
    const controller = new AbortController();
    const pending = adapter().legs("ZZ500", "2027-02-17", controller.signal);
    while (seen.length === 0) await new Promise((resolve) => setImmediate(resolve));
    seen.length = 0;
    controller.abort();
    expect((await failure(pending)).reason).toBe("unavailable");
    // Also when the headers came and the body was cut off.
    reply = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('[{"departure":');
    };
    const halfway = new AbortController();
    const partial = adapter().legs("ZZ500", "2027-02-17", halfway.signal);
    while (seen.length === 0) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
    halfway.abort();
    expect((await failure(partial)).reason).toBe("unavailable");
  });

  it("a redirect is unavailable, and neither its target nor the key sees a second request", async () => {
    const elsewhere: Seen[] = [];
    const other = createServer((req, res) => {
      elsewhere.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const target = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    try {
      for (const location of [`${target}/flights/number/ZZ500/2027-02-17`, `${base}/elsewhere`]) {
        seen.length = 0;
        reply = (res) => {
          res.writeHead(302, { location });
          res.end();
        };
        const error = await failure(adapter().legs("ZZ500", "2027-02-17"));
        expect(error.reason, location).toBe("unavailable");
        expect(error.message).not.toContain(KEY);
        // One call, one GET: the redirect is not followed, on another host or the same one.
        expect(seen.map((s) => s.url)).toEqual(["/flights/number/ZZ500/2027-02-17"]);
      }
      expect(elsewhere).toEqual([]);
    } finally {
      other.closeAllConnections();
      await new Promise((resolve) => other.close(resolve));
    }
  });

  it("a redirect whose body never ends is unavailable, and the adapter closes that connection", async () => {
    let closed: Promise<void> = Promise.resolve();
    reply = (res) => {
      closed = new Promise((resolve) => res.socket?.once("close", () => resolve()));
      res.writeHead(302, { location: `${base}/elsewhere`, "content-type": "text/plain" });
      res.write("moved, and this body never ends");
    };
    const error = await failure(adapter().legs("ZZ500", "2027-02-17"));
    expect(error.reason).toBe("unavailable");
    expect(seen).toHaveLength(1);
    // The server sees the client close the connection; the server never ends the response.
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      closed.then(() => "closed by the client"),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("still open"), 2000);
      }),
    ]);
    clearTimeout(timer);
    expect(outcome).toBe("closed by the client");
  });

  it("the body of an answer that is not read is let go", async () => {
    for (const code of [404, 400, 429, 401, 403, 500, 503]) {
      let cancelled = false;
      let init: RequestInit | undefined;
      const flights = new AeroDataBoxFlightSchedules({
        key: KEY,
        baseUrl: base,
        fetch: async (_input, given) => {
          init = given;
          const body = new ReadableStream<Uint8Array>({
            pull: () => undefined,
            cancel: () => {
              cancelled = true;
            },
          });
          return new Response(body, { status: code });
        },
      });
      await failure(flights.legs("ZZ500", "2027-02-17"));
      expect(cancelled, String(code)).toBe(true);
      expect(init?.redirect, String(code)).toBe("error");
      expect(init?.signal?.aborted, String(code)).toBe(true);
    }
  });

  it("the key is in no error", async () => {
    const answers: Reply[] = [
      status(204),
      status(404),
      json([]),
      status(400, KEY),
      status(429, KEY),
      status(401, KEY),
      status(403),
      status(500, KEY),
      status(200, `{${KEY}`),
    ];
    const errors: FlightSchedulesError[] = [];
    for (const answer of answers) {
      reply = answer;
      errors.push(await failure(adapter().legs("ZZ500", "2027-02-17")));
    }
    errors.push(await failure(adapter("http://127.0.0.1:1").legs("ZZ500", "2027-02-17")));
    // A fetch that fails with the key and the URL in its own error.
    const leaky = new AeroDataBoxFlightSchedules({
      key: KEY,
      fetch: async (input) => {
        throw new Error(`failed ${String(input)} with ${KEY}`);
      },
    });
    errors.push(await failure(leaky.legs("ZZ500", "2027-02-17")));
    expect(errors).toHaveLength(11);
    for (const error of errors) {
      const seenText = [
        error.message,
        String(error.stack),
        JSON.stringify(error),
        String(error.cause ?? ""),
      ].join("\n");
      expect(seenText).not.toContain(KEY);
      // Nor the flight or the date the call was for.
      expect(seenText).not.toContain("ZZ500");
      expect(seenText).not.toContain("2027-02-17");
    }
  });
});
