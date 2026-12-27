import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BookingFileType,
  BookingStatus,
  BookingsResponse,
  BookingType,
  BudgetSummary,
  CostBasis,
  CostCategory,
  CostPhase,
  CostStatus,
  ItineraryResponse,
  LegKind,
  LegMode,
  Pace,
  PlaceKind,
  PlaceSearchAccepted,
  PlaceSearchFailure,
  PlaceSearchResult,
  PlaceSearchStatus,
  PlaceSource,
  ProblemCode,
  StopKind,
  TripListResponse,
  TripRole,
  TripStatus,
  TripWriteResponse,
} from "@whenture/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Profile } from "../../src/app.ts";
import { repoRoot } from "../helpers.ts";
import {
  bookingAdd,
  type Harness,
  harness,
  newId,
  stopAdd,
  type TestUser,
  tokyoKyoto,
  tripState,
} from "./harness.ts";

type Schema = {
  properties?: Record<string, { type?: string; enum?: unknown; "x-extensible-enum"?: unknown }>;
};
type Operation = {
  responses?: Record<string, { content?: Record<string, { schema?: { $ref?: string } }> }>;
};

/* AC15: profiles, contract and speed budgets (the route and contract half). */

const PROFILES: Profile[] = ["home", "cloud"];

describe.each(PROFILES)("profiles, contract and speed budgets: %s profile", (profile) => {
  let h: Harness;
  let alice: TestUser;

  beforeAll(async () => {
    h = harness({ profile });
    alice = await h.user();
  });

  afterAll(async () => {
    await h.close();
  });

  it("every trip and place-search route answers its success status and shape, with no flags on", async () => {
    const tripId = newId();
    const created = await h.call(alice, "POST", "/v1/trips", {
      id: tripId,
      title: "Trip",
      ...tokyoKyoto(),
    });
    expect(created.status).toBe(201);
    expect(TripWriteResponse.parse(created.body)).toEqual({ tripId, tripVersion: 1 });

    const list = await h.call(alice, "GET", "/v1/trips");
    expect(list.status).toBe(200);
    expect(TripListResponse.parse(list.body).trips.map((t) => t.id)).toContain(tripId);

    const changed = await h.call(alice, "POST", `/v1/trips/${tripId}/changes`, {
      changes: [stopAdd({ costInput: { amountMinor: 1000, currency: "JPY", basis: "per_group" } })],
    });
    expect(changed.status).toBe(200);
    expect(TripWriteResponse.parse(changed.body)).toEqual({ tripId, tripVersion: 2 });

    const itinerary = await h.call(alice, "GET", `/v1/trips/${tripId}`);
    expect(itinerary.status).toBe(200);
    expect(ItineraryResponse.parse(itinerary.body).stops).toHaveLength(1);

    const budget = await h.call(alice, "GET", `/v1/trips/${tripId}/budget`);
    expect(budget.status).toBe(200);
    expect(BudgetSummary.parse(budget.body).projected.unconverted).toEqual([
      { currency: "JPY", amountMinor: 1000 },
    ]);

    const add = bookingAdd("restaurant");
    expect((await h.change(alice, tripId, [add])).status).toBe(200);
    const bookings = await h.call(alice, "GET", `/v1/trips/${tripId}/bookings`);
    expect(bookings.status).toBe(200);
    expect(BookingsResponse.parse(bookings.body)).toMatchObject({
      tripId,
      bookings: [{ id: add.id, bookingType: "restaurant" }],
    });

    const searchId = newId();
    const queued = await h.call(alice, "POST", "/v1/place-searches", {
      id: searchId,
      query: "Senso-ji",
    });
    expect(queued.status).toBe(202);
    expect(PlaceSearchAccepted.parse(queued.body)).toEqual({ id: searchId, status: "queued" });
    const polled = await h.call(alice, "GET", `/v1/place-searches/${searchId}`);
    expect(polled.status).toBe(200);
    expect(PlaceSearchResult.parse(polled.body).status).toBe("queued");
  });

  it("a request with an enum value the API does not know is 400 and writes nothing", async () => {
    const created = await h.call(alice, "POST", "/v1/trips", {
      id: newId(),
      title: "Trip",
      status: "on_hold",
    });
    expect(created.status).toBe(400);
    expect(created.body.code).toBe("invalid_request");
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const before = await tripState(h.owner, tripId);
    for (const change of [
      { type: "trip.update", status: "on_hold" },
      { type: "trip.update", paceOverride: "slow" },
      stopAdd({ kind: "karaoke" }),
      {
        type: "cost.add",
        id: newId(),
        category: "tips",
        phase: "in_trip",
        status: "paid",
        amountMinor: 100,
        currency: "PHP",
      },
    ]) {
      const reply = await h.change(alice, tripId, [change]);
      expect(reply.status, JSON.stringify(change)).toBe(400);
      expect(reply.body.code).toBe("invalid_request");
    }
    expect(await tripState(h.owner, tripId)).toEqual(before);
  });
});

describe("profiles, contract and speed budgets: committed contract", () => {
  const openapi = readFileSync(join(repoRoot, "packages/contracts/openapi.json"), "utf8");
  const doc = JSON.parse(openapi) as { paths: Record<string, Record<string, unknown>> };

  it("the committed OpenAPI document has the trip contract, the four problem codes and searchId", () => {
    for (const path of [
      "/v1/trips",
      "/v1/trips/{tripId}",
      "/v1/trips/{tripId}/changes",
      "/v1/trips/{tripId}/budget",
      "/v1/trips/{tripId}/bookings",
      "/v1/trips/{tripId}/bookings/{bookingId}/files",
      "/v1/trips/{tripId}/files/{fileId}",
      "/v1/place-searches",
      "/v1/place-searches/{searchId}",
    ]) {
      expect(Object.keys(doc.paths), path).toContain(path);
    }
    for (const code of [
      "forbidden",
      "conflict",
      "idempotency_key_required",
      "idempotency_key_reused",
    ]) {
      expect(openapi, code).toContain(`"${code}"`);
    }
    const schemas = (JSON.parse(openapi) as { components: { schemas: Record<string, Schema> } })
      .components.schemas;
    expect(schemas.Problem?.properties?.code).toEqual({
      type: "string",
      enum: ["unauthenticated", "unknown_user", "invalid_request", "not_found", "internal"],
    });
    const tripCode = schemas.TripProblem?.properties?.code;
    expect(tripCode?.type).toBe("string");
    expect(tripCode).not.toHaveProperty("enum");
    expect(tripCode?.["x-extensible-enum"]).toEqual([...ProblemCode.options]);
    expect(ProblemCode.options).toHaveLength(9);

    /** The schema each documented 4xx or 5xx response of a path points at. */
    const problemRefs = (path: string): string[] =>
      Object.values(doc.paths[path] ?? {}).flatMap((operation) =>
        Object.entries((operation as Operation).responses ?? {})
          .filter(([status]) => Number(status) >= 400)
          .map(
            ([, response]) =>
              response.content?.["application/problem+json"]?.schema?.$ref ?? "none",
          ),
      );
    const tripPaths = Object.keys(doc.paths).filter(
      (p) => p.startsWith("/v1/trips") || p.startsWith("/v1/place-searches"),
    );
    expect(tripPaths).toHaveLength(9);
    for (const path of tripPaths) {
      const refs = problemRefs(path);
      expect(refs.length, path).toBeGreaterThan(0);
      expect(new Set(refs), path).toEqual(new Set(["#/components/schemas/TripProblem"]));
    }
    for (const path of ["/v1/year", "/v1/destinations/{destinationId}/month"]) {
      const refs = problemRefs(path);
      expect(refs.length, path).toBeGreaterThan(0);
      expect(new Set(refs), path).toEqual(new Set(["#/components/schemas/Problem"]));
    }
    const lookup = JSON.stringify(doc.paths["/v1/place-searches/{searchId}"]);
    expect(lookup).toContain('"name":"searchId"');
    expect(
      Object.keys(doc.paths).some((p) => p.includes("{id}") && p.startsWith("/v1/place-searches")),
    ).toBe(false);
  });

  it("every enum in a response of the new routes is an open list; every request enum is closed", () => {
    const components = (JSON.parse(openapi) as { components: { schemas: Record<string, unknown> } })
      .components.schemas;
    type Found = { closed: string[][]; open: string[][]; consts: unknown[]; skipIf: boolean };
    /** Every enum, const and x-extensible-enum under a schema, following $refs once each. */
    const NAME_MAPS = new Set(["properties", "patternProperties", "dependentSchemas", "$defs"]);
    const collect = (
      node: unknown,
      found: Found,
      seen = new Set<string>(),
      isNameMap = false,
    ): Found => {
      if (Array.isArray(node)) {
        for (const item of node) collect(item, found, seen);
        return found;
      }
      if (node === null || typeof node !== "object") return found;
      const record = node as Record<string, unknown>;
      const ref = record.$ref;
      if (typeof ref === "string" && !seen.has(ref)) {
        seen.add(ref);
        collect(components[ref.replace("#/components/schemas/", "")], found, seen);
      }
      if (Array.isArray(record.enum)) found.closed.push(record.enum as string[]);
      if ("const" in record) found.consts.push(record.const);
      if (Array.isArray(record["x-extensible-enum"])) {
        found.open.push(record["x-extensible-enum"] as string[]);
      }
      for (const [key, value] of Object.entries(record)) {
        // In a response, an `if` condition only selects which `then` applies, so its `const` limits
        // no value. In a name map, `if` is a property name and is walked like any other.
        if (key === "if" && found.skipIf && !isNameMap) continue;
        if (key !== "enum" && key !== "x-extensible-enum") {
          collect(value, found, seen, !isNameMap && NAME_MAPS.has(key));
        }
      }
      return found;
    };
    const empty = (skipIf: boolean): Found => ({ closed: [], open: [], consts: [], skipIf });
    const responses = empty(true);
    const requests = empty(false);
    const tripPaths = Object.keys(doc.paths).filter(
      (p) => p.startsWith("/v1/trips") || p.startsWith("/v1/place-searches"),
    );
    expect(tripPaths).toHaveLength(9);
    for (const path of tripPaths) {
      for (const operation of Object.values(doc.paths[path] ?? {})) {
        const op = operation as Record<string, unknown>;
        collect(op.responses, responses);
        collect(op.requestBody, requests);
        collect(op.parameters, requests);
      }
    }
    /** Each list as JSON, without the `null` a nullable field adds. */
    const lists = (found: string[][]) =>
      found.map((values) => JSON.stringify(values.filter((value) => value !== null)));

    expect(responses.closed, "closed enums in responses").toEqual([]);
    expect(responses.consts, "consts in responses").toEqual([]);
    const open = new Set(lists(responses.open));
    for (const values of [
      TripStatus.options,
      TripRole.options,
      Pace.options,
      StopKind.options,
      PlaceKind.options,
      PlaceSource.options,
      LegKind.options,
      LegMode.options,
      CostCategory.options,
      CostBasis.options,
      PlaceSearchStatus.options,
      PlaceSearchFailure.options,
      ProblemCode.options,
      BookingType.options,
      BookingStatus.options,
      BookingFileType.options,
    ]) {
      expect(open.has(JSON.stringify(values)), values.join(",")).toBe(true);
    }

    expect(requests.open, "open lists in requests").toEqual([]);
    const closed = new Set(lists(requests.closed));
    for (const values of [
      TripStatus.options,
      Pace.options,
      StopKind.options,
      PlaceKind.options,
      LegMode.options,
      CostCategory.options,
      CostPhase.options,
      CostStatus.options,
      CostBasis.options,
      BookingType.options,
      BookingStatus.options,
    ]) {
      expect(closed.has(JSON.stringify(values)), values.join(",")).toBe(true);
    }
  });

  it("the contract only grows: an upload, a download and the files of a booking", () => {
    type Media = Record<string, { schema: Schema & { $ref?: string; format?: string } }>;
    type FileOperation = {
      parameters: { name: string; in: string; required: boolean }[];
      requestBody: { required: boolean; content: Media };
      responses: Record<
        string,
        { content: Media; headers?: Record<string, { required: boolean; schema: unknown }> }
      >;
    };
    const { schemas } = (
      JSON.parse(openapi) as {
        components: { schemas: Record<string, Schema & { required: string[] }> };
      }
    ).components;

    const upload = doc.paths["/v1/trips/{tripId}/bookings/{bookingId}/files"]
      ?.post as FileOperation;
    expect(upload.parameters.map((p) => [p.name, p.in, p.required])).toEqual([
      ["tripId", "path", true],
      ["bookingId", "path", true],
      ["idempotency-key", "header", true],
    ]);
    expect(upload.requestBody.required).toBe(true);
    expect(Object.keys(upload.requestBody.content)).toEqual(["multipart/form-data"]);
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    expect(upload.requestBody.content["multipart/form-data"]?.schema).toEqual(
      ref("BookingFileForm"),
    );
    expect(schemas.BookingFileForm?.required).toEqual(["id", "file"]);
    expect(schemas.BookingFileForm?.properties?.id).toMatchObject({
      type: "string",
      format: "uuid",
    });
    expect(schemas.BookingFileForm?.properties?.file).toMatchObject({
      type: "string",
      format: "binary",
    });
    expect(Object.keys(upload.responses)).toEqual([
      "201",
      "400",
      "401",
      "403",
      "404",
      "409",
      "422",
    ]);
    expect(upload.responses["201"]?.content["application/json"]?.schema).toEqual(
      ref("BookingFileResponse"),
    );

    // One schema for the file of the answer and for each file of the list, both required.
    expect(schemas.BookingFileResponse?.required).toContain("file");
    expect(schemas.BookingFileResponse?.properties?.file).toEqual(ref("BookingFile"));
    const bookings = schemas.BookingsResponse?.properties?.bookings as unknown as {
      items: { required: string[]; properties: Record<string, unknown> };
    };
    expect(bookings.items.required).toContain("files");
    expect(bookings.items.properties.files).toEqual({ type: "array", items: ref("BookingFile") });

    const download = doc.paths["/v1/trips/{tripId}/files/{fileId}"]?.get as FileOperation;
    const ok = download.responses["200"];
    const binary = { schema: { type: "string", format: "binary" } };
    expect(ok?.content).toEqual({
      "application/pdf": binary,
      "image/jpeg": binary,
      "image/png": binary,
    });
    expect(Object.keys(ok?.headers ?? {}).sort()).toEqual([
      "Cache-Control",
      "Content-Disposition",
      "Content-Length",
      "Content-Security-Policy",
      "X-Content-Type-Options",
    ]);
    expect(Object.keys(download.responses)).toEqual(["200", "400", "401", "403", "404"]);
    expect(schemas.TripChangesRequest).toBeDefined();
    expect(JSON.stringify(schemas.TripChangesRequest)).toContain('"file.remove"');
  });

  it("the generated web client uses searchId as the lookup path parameter", () => {
    const client = readFileSync(join(repoRoot, "apps/web/src/api/schema.gen.ts"), "utf8");
    expect(client).toContain('"/v1/place-searches/{searchId}"');
    expect(client).toMatch(/searchId: string/);
  });
});
