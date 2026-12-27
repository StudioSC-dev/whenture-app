import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

interface OpenApiDocument {
  components: { schemas: Record<string, unknown> };
  paths: Record<
    string,
    { get?: { responses: Record<string, { content?: Record<string, { schema?: unknown }> }> } }
  >;
}

const document = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "openapi.json"), "utf8"),
) as OpenApiDocument;

const id = "0192f3a4-7b1c-7d2e-9a3b-4c5d6e7f8a9b";
const candidate = {
  providerRef: "osm:node/1",
  lat: 35.68,
  lng: 139.76,
  category: "tourism",
  type: "museum",
  source: "osm",
  attribution: "OpenStreetMap contributors",
};

/** The result route's own 200 `application/json` schema; its `$ref`s resolve against `components`. */
function compileResult() {
  const schema =
    document.paths["/v1/place-searches/{searchId}"]?.get?.responses["200"]?.content?.[
      "application/json"
    ]?.schema;
  if (schema === undefined) throw new Error("the result route declares no 200 JSON schema");
  const ajv = new Ajv2020({ strict: true, strictRequired: false, formats: { uuid: true } });
  ajv.addKeyword({ keyword: "x-extensible-enum", schemaType: "array" });
  // The document root carries `components`, which is where the `$ref`s point.
  ajv.addKeyword({ keyword: "components", schemaType: "object" });
  return ajv.compile({ ...(schema as object), components: document.components });
}

describe("place search result in the committed OpenAPI document", () => {
  const validate = compileResult();

  it("rejects done without candidates", () => {
    expect(validate({ id, status: "done" })).toBe(false);
  });

  it("rejects failed without a reason", () => {
    expect(validate({ id, status: "failed" })).toBe(false);
  });

  it("accepts complete done and failed bodies", () => {
    expect(validate({ id, status: "done", candidates: [candidate] })).toBe(true);
    expect(validate({ id, status: "done", candidates: [] })).toBe(true);
    expect(validate({ id, status: "failed", reason: "unavailable" })).toBe(true);
  });

  it("accepts queued and running without either field", () => {
    expect(validate({ id, status: "queued" })).toBe(true);
    expect(validate({ id, status: "running" })).toBe(true);
  });

  it("accepts an unknown status and an unknown reason", () => {
    expect(validate({ id, status: "paused" })).toBe(true);
    expect(validate({ id, status: "failed", reason: "quota_exceeded" })).toBe(true);
  });

  it("keeps status an open list", () => {
    const schema = document.components.schemas.PlaceSearchResult as {
      properties: { status: Record<string, unknown> };
    };
    expect(schema.properties.status["x-extensible-enum"]).toEqual([
      "queued",
      "running",
      "done",
      "failed",
    ]);
    expect(schema.properties.status).not.toHaveProperty("enum");
  });
});
