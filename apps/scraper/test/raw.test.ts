import { gunzipSync } from "node:zlib";
import { MemoryBlobStore } from "@whenture/ports/fakes";
import { describe, expect, it } from "vitest";
import type { RecordedResponse } from "../src/browser/capture.ts";
import {
  buildCaptureIndex,
  type CaptureMeta,
  captureIndexKey,
  captureResponseKey,
  captureTimestamp,
  pathSlug,
  rawRunDate,
  rawRunKey,
  writeCapture,
  writeRawRun,
} from "../src/store/raw.ts";

const enc = new TextEncoder();

function recorded(seq: number, url: string, body: string, extra = {}): RecordedResponse {
  return {
    seq,
    url,
    status: 200,
    contentType: "application/json; charset=utf-8",
    body: enc.encode(body),
    capturedAt: "2026-11-17T02:30:00.000Z",
    resourceType: "xhr",
    method: "GET",
    ...extra,
  };
}

const meta: CaptureMeta = {
  startUrl: "https://www.google.com/travel/flights?q=x",
  query: { from: "MNL", to: "HND", depart: "2027-02-17", return: "2027-02-27" },
  startedAt: "2026-11-17T02:30:00.000Z",
  finishedAt: "2026-11-17T02:31:00.000Z",
  blocked: null,
  steps: [{ name: "open search", ok: true, newResponses: 2 }],
};

describe("capture keys", () => {
  it("formats the timestamp in UTC, ISO 8601 basic", () => {
    expect(captureTimestamp(new Date("2026-11-17T02:30:05.123Z"))).toBe("20261117T023005Z");
  });

  it("slugs paths", () => {
    expect(pathSlug("/")).toBe("");
    expect(pathSlug("")).toBe("");
    expect(pathSlug("/travel/flights")).toBe("-travel-flights");
    expect(pathSlug("/travel/flights/")).toBe("-travel-flights");
    expect(
      pathSlug(
        "/_/FlightsFrontendUi/data/travel.frontend.flights.FlightsFrontendService/GetCalendarGraph",
      ),
    ).toBe(
      "-_-FlightsFrontendUi-data-travel.frontend.flights.FlightsFrontendService-GetCalendarGraph",
    );
    expect(pathSlug("/a b//c%20d/..")).toBe("-a-b-c-20d-..");
    expect(pathSlug(`/${"x".repeat(200)}/GetCalendarGraph`)).toMatch(/^-x{103}-GetCalendarGraph$/);
  });

  it("builds response keys exactly as capture/{source}/{timestamp}/NNN-{host}{path-slug}.bin", () => {
    expect(
      captureResponseKey(
        "google_flights",
        "20261117T023005Z",
        7,
        "https://www.google.com/travel/flights?q=Flights%20to%20HND",
      ),
    ).toBe("capture/google_flights/20261117T023005Z/007-www.google.com-travel-flights.bin");
    expect(captureResponseKey("google_flights", "T", 1, "https://WWW.Google.com/")).toBe(
      "capture/google_flights/T/001-www.google.com.bin",
    );
    expect(captureResponseKey("google_flights", "T", 1234, "http://127.0.0.1:8080/api/x")).toBe(
      "capture/google_flights/T/1234-127.0.0.1-api-x.bin",
    );
    expect(captureResponseKey("google_flights", "T", 2, "not a url")).toBe(
      "capture/google_flights/T/002-unknown.bin",
    );
    expect(captureIndexKey("google_flights", "T")).toBe("capture/google_flights/T/index.json");
  });
});

describe("capture index", () => {
  it("lists every response with key, url, status, content type, size and time", () => {
    const index = buildCaptureIndex(
      "google_flights",
      "20261117T023000Z",
      [
        recorded(1, "https://www.google.com/travel/flights", "<html></html>", {
          resourceType: "document",
          contentType: "text/html",
        }),
        recorded(2, "https://www.google.com/_/rpc", "", {
          status: 302,
          bodyError: "redirect",
          method: "POST",
          postData: "f.req=%5B%5D",
        }),
      ],
      meta,
    );
    expect(index).toEqual({
      version: 1,
      source: "google_flights",
      timestamp: "20261117T023000Z",
      ...meta,
      responseCount: 2,
      totalBytes: 13,
      responses: [
        {
          seq: 1,
          key: "capture/google_flights/20261117T023000Z/001-www.google.com-travel-flights.bin",
          url: "https://www.google.com/travel/flights",
          status: 200,
          contentType: "text/html",
          size: 13,
          capturedAt: "2026-11-17T02:30:00.000Z",
          resourceType: "document",
          method: "GET",
        },
        {
          seq: 2,
          key: "capture/google_flights/20261117T023000Z/002-www.google.com-_-rpc.bin",
          url: "https://www.google.com/_/rpc",
          status: 302,
          contentType: "application/json; charset=utf-8",
          size: 0,
          capturedAt: "2026-11-17T02:30:00.000Z",
          resourceType: "xhr",
          method: "POST",
          postData: "f.req=%5B%5D",
          bodyError: "redirect",
        },
      ],
    });
  });

  it("writes bodies as-is and index.json through the BlobStore", async () => {
    const store = new MemoryBlobStore();
    const body = ")]}'\n[[1,2]]";
    const { indexKey } = await writeCapture(
      store,
      "google_flights",
      "20261117T023000Z",
      [recorded(1, "https://www.google.com/_/data", body)],
      { ...meta, blocked: { reason: "captcha" } },
    );
    const keys: string[] = [];
    for await (const k of store.list("capture/")) keys.push(k);
    expect(keys).toEqual([
      "capture/google_flights/20261117T023000Z/001-www.google.com-_-data.bin",
      "capture/google_flights/20261117T023000Z/index.json",
    ]);
    expect(new TextDecoder().decode((await store.get(keys[0] ?? "")) ?? undefined)).toBe(body);
    const index = JSON.parse(new TextDecoder().decode((await store.get(indexKey)) ?? undefined));
    expect(index.blocked).toEqual({ reason: "captcha" });
    expect(index.responses[0].size).toBe(enc.encode(body).byteLength);
    expect(store.contentTypeOf(indexKey)).toBe("application/json");
  });
});

describe("runner raw key", () => {
  it("is raw/{source}/{yyyy-mm-dd}/{run_id}.json.gz with the Manila date", () => {
    const runId = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    expect(rawRunKey("google_flights", new Date("2026-11-17T02:00:00Z"), runId)).toBe(
      `raw/google_flights/2026-11-17/${runId}.json.gz`,
    );
    // 17:00 UTC is 01:00 the next day in Manila.
    expect(rawRunDate(new Date("2026-11-17T17:00:00Z"))).toBe("2026-11-18");
  });

  it("writes gzipped JSON with base64 bodies", async () => {
    const store = new MemoryBlobStore();
    const key = await writeRawRun(store, "stub", new Date("2026-11-17T02:00:00Z"), "run-1", [
      {
        url: "https://example.test/a",
        status: 200,
        contentType: "application/json",
        body: enc.encode('{"a":1}'),
        capturedAt: "2026-11-17T02:00:00.000Z",
      },
    ]);
    expect(key).toBe("raw/stub/2026-11-17/run-1.json.gz");
    const stored = await store.get(key);
    const doc = JSON.parse(gunzipSync(stored ?? new Uint8Array()).toString("utf8"));
    expect(doc.version).toBe(1);
    expect(Buffer.from(doc.responses[0].body, "base64").toString("utf8")).toBe('{"a":1}');
  });
});
