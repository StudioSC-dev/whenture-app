import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ApiClient } from "../../src/api/client.ts";
import { airportTable, zoneAccepted } from "../../src/routes/trips/airports.ts";
import {
  detailsOpen,
  type EndValues,
  type PartValues,
} from "../../src/routes/trips/booking-form.ts";
import {
  ASK_FIRST,
  BUSY,
  FAILED,
  FILLED_ALL,
  FILLED_SOME,
  failedText,
  filledText,
  filledTimes,
  fillPart,
  type Leg,
  type LegSide,
  LOOKUP_LIMIT_MS,
  legText,
  lookupRequest,
  readAnswer,
  retryAfterMs,
  runLookup,
  sidesOpened,
} from "../../src/routes/trips/flight-lookup.ts";
import { listFiles } from "../helpers/files.ts";
import { repoRoot, webRoot } from "../helpers/paths.ts";

const NAIA = "Ninoy Aquino International Airport";
const HANEDA = "Tokyo International Airport";
const MANILA = "Asia/Manila";
const TOKYO = "Asia/Tokyo";
const BANGKOK = "Asia/Bangkok";
const HONG_KONG = "Asia/Hong_Kong";

/** A small table in the real table's form. */
const TABLE = airportTable(
  [
    `BKK|Suvarnabhumi Airport|Bangkok|TH|${BANGKOK}`,
    `HND|${HANEDA}|Tokyo|JP|${TOKYO}`,
    `MNL|${NAIA}|Manila|PH|${MANILA}`,
    "ZZX|Example Field|Example City|ZZ|Mars/Olympus",
  ].join("\n"),
);

const EMPTY: EndValues = {
  date: "",
  time: "",
  tz: null,
  name: "",
  airport: "",
  terminal: "",
  address: "",
};
const end = (over: Partial<EndValues> = {}): EndValues => ({ ...EMPTY, ...over });
const part = (start: Partial<EndValues> = {}, arrival: Partial<EndValues> = {}): PartValues => ({
  key: "part-1",
  number: "ZZ428",
  start: end(start),
  end: end(arrival),
});

const NOTHING: LegSide = {
  airport: null,
  airportName: null,
  date: null,
  time: null,
  tz: null,
  terminal: null,
};
const side = (over: Partial<LegSide> = {}): LegSide => ({ ...NOTHING, ...over });

/** Manila 23:50 to Haneda 05:10 the day after, as a source names them. */
const NIGHT: Leg = {
  departure: side({
    airport: "MNL",
    airportName: "Manila Example",
    date: "2027-10-04",
    time: "23:50",
    tz: MANILA,
    terminal: "3",
  }),
  arrival: side({
    airport: "HND",
    airportName: "Tokyo Example",
    date: "2027-10-05",
    time: "05:10",
    tz: TOKYO,
    terminal: "2",
  }),
};

/** Only the arrival end: Hong Kong at 13:15, terminal 1. */
const ARRIVAL_ONLY: Leg = {
  departure: NOTHING,
  arrival: side({
    airport: "HKG",
    airportName: "Hong Kong Example",
    date: "2027-10-04",
    time: "13:15",
    tz: HONG_KONG,
    terminal: "1",
  }),
};

describe("a leg fills what it holds and leaves the rest", () => {
  test("a complete leg fills both airports, dates, times, terminals, zones and names", () => {
    const filled = fillPart(part(), NIGHT, TABLE);
    expect(filled.start).toEqual({
      date: "2027-10-04",
      time: "23:50",
      tz: MANILA,
      name: NAIA,
      airport: "MNL",
      terminal: "3",
      address: "",
    });
    expect(filled.end).toEqual({
      date: "2027-10-05",
      time: "05:10",
      tz: TOKYO,
      name: HANEDA,
      airport: "HND",
      terminal: "2",
      address: "",
    });
    expect(filled.key).toBe("part-1");
    expect(filled.number).toBe("ZZ428");
  });

  test("a leg with one side keeps every typed value of the other side", () => {
    const typed = {
      date: "2027-10-04",
      time: "09:00",
      tz: BANGKOK,
      name: "Typed name",
      airport: "BKK",
      terminal: "T9",
      address: "1 Example Road",
    };
    const filled = fillPart(part(typed, { address: "2 Example Road" }), ARRIVAL_ONLY, TABLE);
    expect(filled.start).toEqual(typed);
    expect(filled.end).toMatchObject({
      airport: "HKG",
      date: "2027-10-04",
      time: "13:15",
      terminal: "1",
      address: "2 Example Road",
    });
  });

  test("a side with an airport and no date or time keeps the typed date and time", () => {
    const leg = { departure: side({ airport: "MNL" }), arrival: side({ airport: "HND" }) };
    const filled = fillPart(
      part({ date: "2027-10-04", time: "23:50" }, { date: "2027-10-05", time: "05:10" }),
      leg,
      TABLE,
    );
    expect(filled.start).toMatchObject({ airport: "MNL", date: "2027-10-04", time: "23:50" });
    expect(filled.end).toMatchObject({ airport: "HND", date: "2027-10-05", time: "05:10" });
  });

  test("a supplied departure date does not move the arrival date", () => {
    const leg = { departure: side({ date: "2027-10-06" }), arrival: side({ airport: "HND" }) };
    const filled = fillPart(part({ date: "2027-10-04" }, { date: "2027-10-04" }), leg, TABLE);
    expect(filled.start.date).toBe("2027-10-06");
    expect(filled.end?.date).toBe("2027-10-04");
  });

  test("the zone is the table's when the table has the code and the check accepts it", () => {
    const leg = { departure: side({ airport: "HND", tz: BANGKOK }), arrival: NOTHING };
    expect(fillPart(part({ tz: MANILA }), leg, TABLE).start.tz).toBe(TOKYO);
  });

  test("the zone is the leg's when the table lacks the code", () => {
    const filled = fillPart(part({}, { tz: MANILA }), ARRIVAL_ONLY, TABLE);
    expect(filled.end?.tz).toBe(HONG_KONG);
  });

  test("the zone is the leg's when there is no table", () => {
    expect(fillPart(part({ tz: BANGKOK }), NIGHT, null).start.tz).toBe(MANILA);
  });

  test("the zone is the leg's when the table's zone is refused and the leg's is accepted", () => {
    const leg = { departure: side({ airport: "ZZX", tz: TOKYO }), arrival: NOTHING };
    const accepts = (zone: string) => zone !== "Mars/Olympus" && zoneAccepted(zone);
    expect(fillPart(part({ tz: BANGKOK }), leg, TABLE, accepts).start.tz).toBe(TOKYO);
  });

  test("the zone held before stays when neither is accepted", () => {
    const leg = { departure: side({ airport: "ZZX", tz: "Mars/Olympus" }), arrival: NOTHING };
    const accepts = (zone: string) => zone !== "Mars/Olympus" && zoneAccepted(zone);
    expect(fillPart(part({ tz: BANGKOK }), leg, TABLE, accepts).start.tz).toBe(BANGKOK);
    expect(fillPart(part(), leg, TABLE, accepts).start.tz).toBeNull();
  });

  test("the name follows the airport as a typed one does, and takes the leg's only when empty", () => {
    const leg = (airport: string) => ({
      departure: side({ airport, airportName: "Leg Name" }),
      arrival: NOTHING,
    });
    const filled = (from: Partial<EndValues>, airport: string) =>
      fillPart(part(from), leg(airport), TABLE).start.name;
    // Empty: the table's name for a code it has, otherwise the leg's.
    expect(filled({}, "MNL")).toBe(NAIA);
    expect(filled({}, "HKG")).toBe("Leg Name");
    // The airport before's own name follows to the new airport, or empties and takes the leg's.
    expect(filled({ airport: "HND", name: HANEDA }, "MNL")).toBe(NAIA);
    expect(filled({ airport: "HND", name: HANEDA }, "HKG")).toBe("Leg Name");
    // A name of its own stays, whatever the airport.
    expect(filled({ airport: "HND", name: "Typed name" }, "MNL")).toBe("Typed name");
    expect(filled({ name: "Typed name" }, "HKG")).toBe("Typed name");
    // The same code as the form held, however written: the name stays, and an empty one takes the
    // leg's, also when the table names the airport otherwise.
    expect(filled({ airport: "MNL", name: "" }, "MNL")).toBe("Leg Name");
    expect(filled({ airport: " mnl ", name: "" }, "MNL")).toBe("Leg Name");
    expect(filled({ airport: "MNL", name: "Typed name" }, "MNL")).toBe("Typed name");
    expect(filled({ airport: "MNL", name: NAIA }, "MNL")).toBe(NAIA);
  });

  test("a terminal opens More details", () => {
    expect(sidesOpened(NIGHT)).toEqual({ start: true, end: true });
    expect(sidesOpened(ARRIVAL_ONLY)).toEqual({ start: false, end: true });
    const filled = fillPart(part(), ARRIVAL_ONLY, TABLE);
    expect(detailsOpen(filled.start, null)).toBe(false);
    expect(detailsOpen(filled.end ?? EMPTY, null)).toBe(true);
  });
});

describe("what the lookup sends and says", () => {
  test("a tap needs a number the contract takes and a departure date", () => {
    const request = lookupRequest("zz 428", "2027-10-04");
    expect(request).toMatchObject({ flightNumber: "ZZ428", date: "2027-10-04" });
    expect(request?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-/);
    expect(lookupRequest("", "2027-10-04")).toBeNull();
    expect(lookupRequest("ZZ428", "")).toBeNull();
    expect(lookupRequest("not a flight", "2027-10-04")).toBeNull();
    expect(FAILED.bad_request).toBe(ASK_FIRST);
  });

  test("the filled line, the rows and the allowance line", () => {
    expect(filledText(NIGHT)).toBe(FILLED_ALL);
    expect(filledText(ARRIVAL_ONLY)).toBe(FILLED_SOME);
    expect(legText(NIGHT)).toBe("MNL 23:50 to HND 05:10");
    expect(legText(ARRIVAL_ONLY)).toBe("not given not given to HKG 13:15");
    expect(failedText("not_found", true)).toEqual({ message: FAILED.not_found, busy: true });
    expect(failedText("limit_reached", true)).toEqual({
      message: FAILED.limit_reached,
      busy: false,
    });
    expect(BUSY).toBe("Many lookups today. They pause once the week's allowance is used.");
  });

  test("an answer is read field by field, and an unknown status is not finished", () => {
    expect(readAnswer({ id: "x", status: "running" })).toBeNull();
    expect(readAnswer({ id: "x", status: "paused" })).toBeNull();
    expect(readAnswer({ status: "failed", reason: "something new", busyToday: true })).toEqual({
      kind: "failed",
      reason: "unavailable",
      busyToday: true,
    });
    expect(
      readAnswer({
        status: "done",
        legs: [{ departure: { airport: "mnl", time: "9:40" }, arrival: { tz: "Mars/Olympus" } }],
        attribution: "Example line",
        attributionUrl: "http://example.test/",
        busyToday: false,
      }),
    ).toEqual({
      kind: "done",
      legs: [{ departure: NOTHING, arrival: side({ tz: "Mars/Olympus" }) }],
      attribution: "Example line",
      attributionUrl: null,
      busyToday: false,
    });
    expect(retryAfterMs("3")).toBe(3000);
    expect(retryAfterMs(null)).toBe(1000);
    expect(retryAfterMs("soon")).toBe(1000);
  });
});

describe("the 30 seconds count from the tap, the client's loading included", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const request = {
    id: "0190c1d2-0000-7000-8000-000000000000",
    flightNumber: "ZZ428",
    date: "2027-10-04",
  };
  const unavailable = { kind: "failed", reason: "unavailable", busyToday: false };
  /** A client that records each request and answers it the way `answer` says. */
  const clientOf = (sent: string[]) => {
    const answer = (method: string) => (path: string) => {
      sent.push(`${method} ${path}`);
      return Promise.resolve({
        data: method === "POST" ? { id: request.id, status: "queued" } : { status: "running" },
        response: new Response(null, { status: method === "POST" ? 202 : 200 }),
      });
    };
    return { POST: answer("POST"), GET: answer("GET") } as unknown as ApiClient;
  };

  test("a client still loading at 30 seconds ends as unavailable, and one that arrives late sends nothing", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const loading = Promise.withResolvers<ApiClient>();
    let outcome: unknown = "none yet";
    void runLookup(() => loading.promise, request, new AbortController().signal).then((one) => {
      outcome = one;
    });
    await vi.advanceTimersByTimeAsync(LOOKUP_LIMIT_MS - 1);
    expect(outcome).toBe("none yet");
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual(unavailable);
    loading.resolve(clientOf(sent));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);
  });

  test("a client that fails to load ends as unavailable at once", async () => {
    vi.useFakeTimers();
    let outcome: unknown = "none yet";
    void runLookup(
      () => Promise.reject(new Error("the chunk did not load")),
      request,
      new AbortController().signal,
    ).then((one) => {
      outcome = one;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toEqual(unavailable);
  });

  test("a lookup dropped while the client loads answers nothing and sends nothing", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const loading = Promise.withResolvers<ApiClient>();
    const dropped = new AbortController();
    let outcome: unknown = "none yet";
    void runLookup(() => loading.promise, request, dropped.signal).then((one) => {
      outcome = one;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    dropped.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBeNull();
    loading.resolve(clientOf(sent));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);
  });

  test("time spent loading counts: the polls stop 30 seconds after the call", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const loading = Promise.withResolvers<ApiClient>();
    let outcome: unknown = "none yet";
    void runLookup(() => loading.promise, request, new AbortController().signal).then((one) => {
      outcome = one;
    });
    await vi.advanceTimersByTimeAsync(20_000);
    loading.resolve(clientOf(sent));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(outcome).toBe("none yet");
    const before = sent.length;
    expect(before).toBe(1 + 10);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual(unavailable);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(before);
  });
  /** A client whose polls wait for the test; `mono` is what `performance.now()` reads. */
  const heldClient = () => {
    const sent: string[] = [];
    const gets: PromiseWithResolvers<unknown>[] = [];
    const post = (path: string) => {
      sent.push(`POST ${path}`);
      return Promise.resolve({
        data: { id: request.id, status: "queued" },
        response: new Response(null, { status: 202 }),
      });
    };
    const get = (path: string) => {
      sent.push(`GET ${path}`);
      const answer = Promise.withResolvers<unknown>();
      gets.push(answer);
      return answer.promise;
    };
    const client = { POST: post, GET: get } as unknown as ApiClient;
    const clock = { mono: 1_000 };
    vi.spyOn(performance, "now").mockImplementation(() => clock.mono);
    const done = {
      data: {
        status: "done",
        legs: [NIGHT],
        attribution: "A line",
        attributionUrl: null,
        busyToday: false,
      },
      response: new Response(null, { status: 200 }),
    };
    return { sent, gets, client, clock, done };
  };

  test("past 30 seconds by the clock nothing is sent or taken, also before the abort timer has run", async () => {
    // Only the monotonic clock moves: no timer runs, as in a tab whose timers are held back.
    const { sent, gets, client, clock, done } = heldClient();
    const loading = Promise.withResolvers<ApiClient>();
    const outcome = runLookup(() => loading.promise, request, new AbortController().signal);

    // The client arrives late: nothing is sent.
    clock.mono += LOOKUP_LIMIT_MS;
    loading.resolve(client);
    expect(await outcome).toEqual(unavailable);
    expect(sent).toEqual([]);

    // A poll answered after the 30 seconds is not taken, and no poll follows.
    const second = runLookup(() => Promise.resolve(client), request, new AbortController().signal);
    await vi.waitFor(() => expect(gets).toHaveLength(1));
    clock.mono += LOOKUP_LIMIT_MS;
    gets[0]?.resolve(done);
    expect(await second).toEqual(unavailable);
    expect(sent.filter((one) => one.startsWith("GET"))).toHaveLength(1);
  });

  test("a wall clock set forward by more than 30 seconds ends nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { gets, client, clock, done } = heldClient();
    const outcome = runLookup(() => Promise.resolve(client), request, new AbortController().signal);
    await vi.waitFor(() => expect(gets).toHaveLength(1));
    // The device's time is corrected by a minute while a poll is out; only a moment has passed.
    vi.setSystemTime(Date.now() + 60_000);
    clock.mono += 5;
    gets[0]?.resolve(done);
    expect(await outcome).toMatchObject({ kind: "done", legs: [NIGHT] });
  });
});

describe("a fill names the dates and times it supplies", () => {
  test("each date and time the leg holds, under the part's key, and nothing it lacks", () => {
    const leg: Leg = {
      departure: side({ airport: "MNL", date: "2027-10-04", time: "23:50" }),
      arrival: side({ airport: "HND", time: "05:10" }),
    };
    expect(filledTimes("p1", leg)).toEqual(["p1.start.date", "p1.start.time", "p1.end.time"]);
    expect(filledTimes("p1", { departure: side({}), arrival: side({}) })).toEqual([]);
  });
});

describe("the web source names no flight data source", () => {
  const source = join(webRoot, "src");
  const files = listFiles(source);
  /** The source the server uses, and its site's address. */
  const NAME = "aerodatabox";
  const SITE = "aerodatabox.com";

  test("the web source names no flight data source", () => {
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = readFileSync(file, "utf8").toLowerCase();
      const path = relative(source, file);
      if (path !== join("api", "schema.gen.ts")) expect(text, path).not.toContain(NAME);
      expect(text, path).not.toContain(SITE);
    }
  });
});

describe("the local stacks run the made-up flights", () => {
  /** The string settings in the `env` of each `spawn` of the API's `entry` in the file at `path`. */
  const spawnedEnvs = (path: string, entry: string): Record<string, string>[] => {
    const file = ts.createSourceFile(
      path,
      readFileSync(join(repoRoot, path), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const envs: Record<string, string>[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "spawn" &&
        node.arguments.some(
          (arg) =>
            ts.isArrayLiteralExpression(arg) &&
            arg.elements.some((one) => ts.isStringLiteral(one) && one.text === entry),
        )
      ) {
        for (const arg of node.arguments) {
          if (!ts.isObjectLiteralExpression(arg)) continue;
          for (const option of arg.properties) {
            if (!ts.isPropertyAssignment(option) || option.name.getText(file) !== "env") continue;
            if (!ts.isObjectLiteralExpression(option.initializer)) continue;
            const env: Record<string, string> = {};
            for (const setting of option.initializer.properties) {
              if (ts.isPropertyAssignment(setting) && ts.isStringLiteral(setting.initializer)) {
                env[setting.name.getText(file)] = setting.initializer.text;
              }
            }
            envs.push(env);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return envs;
  };

  test("the cloud and local end-to-end stacks give their API the fake source and large caps", () => {
    for (const [path, entry] of [
      ["apps/web/test/cloud/cloud-e2e.test.ts", "src/main.ts"],
      ["apps/web/e2e/local.ts", "apps/api/dist/main.js"],
    ] as const) {
      const envs = spawnedEnvs(path, entry);
      expect(envs, path).toHaveLength(1);
      expect(envs[0], path).toMatchObject({
        FLIGHTS_PROVIDER: "fake",
        FLIGHT_LOOKUPS_SOFT_DAILY: "10000",
        FLIGHT_LOOKUPS_HARD_WEEKLY: "10000",
      });
    }
  });
});
