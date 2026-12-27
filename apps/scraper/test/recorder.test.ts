import { describe, expect, it } from "vitest";
import {
  MAX_POST_DATA,
  type ResponseLike,
  type ResponseSource,
  recordResponses,
} from "../src/browser/capture.ts";

type Listener = (r: ResponseLike) => void;

class FakePage implements ResponseSource {
  listeners = new Set<Listener>();
  on(_event: "response", listener: Listener) {
    this.listeners.add(listener);
  }
  off(_event: "response", listener: Listener) {
    this.listeners.delete(listener);
  }
  emit(r: ResponseLike) {
    for (const l of this.listeners) l(r);
  }
}

function response(
  url: string,
  resourceType: string,
  body: () => Promise<Uint8Array>,
  headers: Record<string, string> = { "content-type": "application/json" },
  status = 200,
  req: { method: string; postData: string | null } = { method: "GET", postData: null },
): ResponseLike {
  return {
    url: () => url,
    status: () => status,
    headers: () => headers,
    body,
    request: () => ({
      resourceType: () => resourceType,
      method: () => req.method,
      postData: () => req.postData,
    }),
  };
}

const bytes = (s: string) => async () => new TextEncoder().encode(s);
const now = () => new Date("2026-11-17T02:30:00.000Z");

describe("recordResponses", () => {
  it("keeps xhr, fetch and document responses in arrival order", async () => {
    const page = new FakePage();
    const rec = recordResponses(page, now);
    let release: (v: Uint8Array) => void = () => undefined;
    const slow = () =>
      new Promise<Uint8Array>((resolve) => {
        release = resolve;
      });
    page.emit(response("https://a.test/", "document", slow, { "content-type": "text/html" }));
    page.emit(response("https://a.test/app.js", "script", bytes("js")));
    page.emit(response("https://a.test/api", "xhr", bytes(")]}'\n[]")));
    page.emit(response("https://a.test/f", "fetch", bytes("{}"), {}));
    expect(rec.count()).toBe(3);
    release(new TextEncoder().encode("<html>"));
    const out = await rec.stop();
    expect(out.map((r) => [r.seq, r.url, r.resourceType, r.contentType])).toEqual([
      [1, "https://a.test/", "document", "text/html"],
      [2, "https://a.test/api", "xhr", "application/json"],
      [3, "https://a.test/f", "fetch", ""],
    ]);
    expect(new TextDecoder().decode(out[0]?.body)).toBe("<html>");
    expect(out[0]?.capturedAt).toBe("2026-11-17T02:30:00.000Z");
  });

  it("saves unreadable bodies empty with the reason instead of failing", async () => {
    const page = new FakePage();
    const rec = recordResponses(page, now);
    page.emit(
      response(
        "https://a.test/r",
        "document",
        () => Promise.reject(new Error("Response body is unavailable for redirect responses")),
        { location: "/x" },
        302,
      ),
    );
    page.emit(response("https://a.test/ok", "xhr", bytes("ok")));
    const out = await rec.stop();
    expect(out[0]).toMatchObject({
      status: 302,
      bodyError: "Response body is unavailable for redirect responses",
    });
    expect(out[0]?.body.byteLength).toBe(0);
    expect(out[1]?.bodyError).toBeUndefined();
  });

  it("gives up on bodies that never finish and stops listening", async () => {
    const page = new FakePage();
    const rec = recordResponses(page, now);
    page.emit(
      response("https://a.test/poll", "xhr", () => new Promise<Uint8Array>(() => undefined)),
    );
    const out = await rec.stop(20);
    expect(out[0]?.bodyError).toBe("body not finished in time");
    expect(page.listeners.size).toBe(0);
  });

  it("keeps the request method and body, cut at the limit", async () => {
    const page = new FakePage();
    const rec = recordResponses(page, now);
    const json = { "content-type": "application/json" };
    page.emit(response("https://a.test/get", "xhr", bytes("a"), json, 200));
    page.emit(
      response("https://a.test/rpc", "fetch", bytes("b"), json, 200, {
        method: "POST",
        postData: "f.req=%5B%5D",
      }),
    );
    page.emit(
      response("https://a.test/log", "fetch", bytes("c"), json, 200, {
        method: "POST",
        postData: "x".repeat(MAX_POST_DATA + 10),
      }),
    );
    const out = await rec.stop();
    expect(out[0]).toMatchObject({ method: "GET" });
    expect(out[0]?.postData).toBeUndefined();
    expect(out[1]).toMatchObject({ method: "POST", postData: "f.req=%5B%5D" });
    expect(out[1]?.postDataTruncated).toBeUndefined();
    expect(out[2]?.postData).toHaveLength(MAX_POST_DATA);
    expect(out[2]?.postDataTruncated).toBe(true);
  });

  it("hands out what it has so far without stopping", async () => {
    const page = new FakePage();
    const rec = recordResponses(page, now);
    page.emit(response("https://a.test/1", "xhr", bytes("one")));
    const first = await rec.snapshot();
    expect(first.map((r) => r.url)).toEqual(["https://a.test/1"]);
    expect(page.listeners.size).toBe(1);
    page.emit(response("https://a.test/2", "fetch", bytes("two")));
    expect((await rec.snapshot()).map((r) => r.seq)).toEqual([1, 2]);
    expect((await rec.stop()).map((r) => new TextDecoder().decode(r.body))).toEqual(["one", "two"]);
  });
});
