import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { FlightLookupQueued, FlightLookupRequest, FlightLookupResult } from "../src/index.ts";

/* STU-951 AC4: the flight lookup's request, its 202 and its four GET shapes, in zod and in the committed document. */

type Content = Record<string, { schema?: unknown }>;
type Operation = {
  requestBody?: { content?: Content };
  responses: Record<string, { content?: Content }>;
};

interface OpenApiDocument {
  components: { schemas: Record<string, unknown> };
  paths: Record<string, { get?: Operation; post?: Operation }>;
}

const document = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "openapi.json"), "utf8"),
) as OpenApiDocument;

const id = "0192f3a4-7b1c-7d2e-9a3b-4c5d6e7f8a9b";
const date = "2027-02-17";
const side = {
  airport: "MNL",
  airportName: "Manila",
  date,
  time: "09:40",
  tz: "Asia/Manila",
  terminal: "3",
};
const empty = {
  airport: null,
  airportName: null,
  date: null,
  time: null,
  tz: null,
  terminal: null,
};
const leg = { departure: side, arrival: { ...side, airport: "NRT", tz: "Asia/Tokyo" } };

const request = (fields: Record<string, unknown>) =>
  FlightLookupRequest.safeParse({ id, flightNumber: "ZZ428", date, ...fields });

/** A URI as the URL parser reads it: a port that is not a number, or a bare scheme, is not one. */
function isUri(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/** A schema of the committed document; its `$ref`s resolve against `components`. */
function compile(schema: unknown, what: string) {
  if (schema === undefined) throw new Error(`the document declares no schema for ${what}`);
  const ajv = new Ajv2020({
    strict: true,
    strictRequired: false,
    formats: { uuid: true, uri: isUri },
  });
  ajv.addKeyword({ keyword: "x-extensible-enum", schemaType: "array" });
  ajv.addKeyword({ keyword: "components", schemaType: "object" });
  return ajv.compile({ ...(schema as object), components: document.components });
}

const lookups = document.paths["/v1/flight-lookups"]?.post;
const result = document.paths["/v1/flight-lookups/{lookupId}"]?.get;

/** The result route's own 200 `application/json` schema. */
const compileResult = () =>
  compile(result?.responses["200"]?.content?.["application/json"]?.schema, "the poll's 200");

/** One accepted and one refused body for each of the four GET shapes. */
const SHAPES: Record<string, { accepted: unknown; refused: unknown }> = {
  queued: {
    accepted: { id, status: "queued" },
    refused: { id, status: ["queued"] },
  },
  running: {
    accepted: { id, status: "running" },
    refused: { status: "running" },
  },
  done: {
    accepted: {
      id,
      status: "done",
      legs: [leg, { departure: empty, arrival: side }],
      attribution: "Flight data by a test source",
      attributionUrl: "https://flights.example/",
      busyToday: false,
    },
    refused: {
      id,
      status: "done",
      legs: [leg],
      attribution: "Flight data by a test source",
      busyToday: false,
    },
  },
  failed: {
    accepted: { id, status: "failed", reason: "limit_reached", busyToday: true },
    refused: { id, status: "failed", reason: "not_found" },
  },
};

describe("flight lookup request", () => {
  it("trims, joins and capitalises a flight number, and refuses what is not one", () => {
    expect(request({ flightNumber: "zz 746" })).toMatchObject({
      success: true,
      data: { flightNumber: "ZZ746" },
    });
    expect(request({ flightNumber: " 5J 5054 " })).toMatchObject({
      success: true,
      data: { flightNumber: "5J5054" },
    });
    expect(request({ flightNumber: "CPA906" })).toMatchObject({
      success: true,
      data: { flightNumber: "CPA906" },
    });
    // A non-breaking space is a space: removed like any other.
    expect(request({ flightNumber: "ZZ\u00a0746" })).toMatchObject({
      success: true,
      data: { flightNumber: "ZZ746" },
    });
    // Letters are A to Z only: a dotless i is refused, although its capital is I.
    for (const flightNumber of [
      "",
      "746",
      "ZZ",
      "ZZ74600",
      "ABCDEFGHIJKLMNOPQRST",
      "5\u0131 5054",
      428,
      null,
    ]) {
      expect(request({ flightNumber }).success, String(flightNumber)).toBe(false);
    }
  });

  it("takes a real calendar date and a UUID v7 id", () => {
    expect(request({}).success).toBe(true);
    for (const bad of ["2027-02-30", "2027-2-17", "17/02/2027", "", null]) {
      expect(request({ date: bad }).success, String(bad)).toBe(false);
    }
    expect(request({ id: "0195f3a0-0000-4000-8000-0000000000aa" }).success).toBe(false);
    expect(request({ id: undefined }).success).toBe(false);
  });
});

describe("flight lookup request and its 202 in the committed document", () => {
  const validateRequest = compile(
    lookups?.requestBody?.content?.["application/json"]?.schema,
    "the POST body",
  );
  const validateQueued = compile(
    lookups?.responses["202"]?.content?.["application/json"]?.schema,
    "the POST's 202",
  );

  it("the document takes a flight number as typed, as the endpoint does", () => {
    for (const flightNumber of [
      "zz 746",
      " 5J 5054 ",
      "CPA906",
      "ZZ428",
      "z z 4 2 8 a",
      "ZZ\u00a0746",
    ]) {
      const body = { id, flightNumber, date };
      expect(validateRequest(body), flightNumber).toBe(true);
      expect(FlightLookupRequest.safeParse(body).success, flightNumber).toBe(true);
    }
    for (const flightNumber of [
      "",
      "746",
      "ZZ",
      "ZZ74600",
      "ABCDEFGHIJKLMNOPQRST",
      "ZZ-746",
      "5\u0131 5054",
    ]) {
      const body = { id, flightNumber, date };
      expect(validateRequest(body), flightNumber).toBe(false);
      expect(FlightLookupRequest.safeParse(body).success, flightNumber).toBe(false);
    }
  });

  it("the 202 is queued and nothing else", () => {
    expect(validateQueued({ id, status: "queued" })).toBe(true);
    expect(FlightLookupQueued.safeParse({ id, status: "queued" }).success).toBe(true);
    for (const status of ["done", "running", "failed"]) {
      expect(validateQueued({ id, status }), status).toBe(false);
      expect(FlightLookupQueued.safeParse({ id, status }).success, status).toBe(false);
    }
  });

  it("the POST lists only the errors it can give", () => {
    expect(Object.keys(lookups?.responses ?? {}).sort()).toEqual([
      "202",
      "400",
      "401",
      "403",
      "409",
      "422",
    ]);
  });
});

describe("flight lookup result", () => {
  const validate = compileResult();

  it.each(Object.entries(SHAPES))("%s: one accepted and one refused example", (_, shape) => {
    expect(FlightLookupResult.safeParse(shape.accepted).success).toBe(true);
    expect(validate(shape.accepted)).toBe(true);
    expect(FlightLookupResult.safeParse(shape.refused).success).toBe(false);
    expect(validate(shape.refused)).toBe(false);
  });

  it("done carries attributionUrl: an https address or null", () => {
    const done = SHAPES.done?.accepted as object;
    for (const attributionUrl of ["https://flights.example/", "https://aerodatabox.com/", null]) {
      const body = { ...done, attributionUrl };
      expect(FlightLookupResult.safeParse(body).success, String(attributionUrl)).toBe(true);
      expect(validate(body), String(attributionUrl)).toBe(true);
    }
    for (const attributionUrl of [
      "http://flights.example/",
      "Flight data by a test source",
      "",
      "https://",
      "https://example.test:abc/",
      "HTTPS://flights.example/",
      "Https://flights.example/",
    ]) {
      const body = { ...done, attributionUrl };
      expect(FlightLookupResult.safeParse(body).success, attributionUrl).toBe(false);
      expect(validate(body), attributionUrl).toBe(false);
    }
  });

  it("at most four legs, and status and reason stay open lists", () => {
    const five = { ...(SHAPES.done?.accepted as object), legs: [leg, leg, leg, leg, leg] };
    expect(FlightLookupResult.safeParse(five).success).toBe(false);
    expect(validate(five)).toBe(false);
    for (const body of [
      { id, status: "paused" },
      { id, status: "failed", reason: "quota_exceeded", busyToday: false },
    ]) {
      expect(FlightLookupResult.safeParse(body).success).toBe(true);
      expect(validate(body)).toBe(true);
    }
  });
});
