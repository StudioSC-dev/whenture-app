import { onlineManager, QueryClient } from "@tanstack/react-query";
import { describe, expect, test, vi } from "vitest";
import { createApiClient } from "../../src/api/client.ts";
import { loadYear } from "../../src/routes/year/year-loader.ts";

const body = { from: "2026-11", months: [], destinations: [] };

const respond = (status: number, text: string, type: string) => async (_r: Request) =>
  new Response(text, { status, headers: { "Content-Type": type } });
const ok = respond(200, JSON.stringify(body), "application/json");

function loader(
  fetchMock: (request: Request) => Promise<Response>,
  token: string | null = "t",
  getGeneration: () => number = () => 0,
) {
  const client = createApiClient({
    baseUrl: "http://localhost",
    getToken: () => token,
    onUnauthorized: () => {},
    fetch: fetchMock,
  });
  const queryClient = new QueryClient();
  return (local: boolean, signal?: AbortSignal) =>
    loadYear({ client, queryClient, getToken: () => token, getGeneration }, { local }, signal);
}

describe("year route requests the year once", () => {
  test("with no bearer it makes no request", async () => {
    const fetchMock = vi.fn(ok);
    expect(await loader(fetchMock, null)(false)).toEqual({ kind: "signed_out", session: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("one GET /v1/year per run: no query string when off, local=true when on", async () => {
    const fetchMock = vi.fn(ok);
    const run = loader(fetchMock);
    expect((await run(false)).kind).toBe("ok");
    expect((await run(false)).kind).toBe("ok");
    expect((await run(true)).kind).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const urls = fetchMock.mock.calls.map(([request]) => new URL(request.url));
    expect(urls.map((url) => url.pathname)).toEqual(["/v1/year", "/v1/year", "/v1/year"]);
    expect(urls.map((url) => url.search)).toEqual(["", "", "?local=true"]);
    expect(fetchMock.mock.calls.map(([request]) => request.method)).toEqual(["GET", "GET", "GET"]);
    expect(fetchMock.mock.calls[0]?.[0].headers.get("Authorization")).toBe("Bearer t");
  });

  test("a run abandoned mid-request is cancelled, and the next run makes its own request", async () => {
    // The first request never answers unless its signal aborts; the second answers at once.
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn(async (request: Request): Promise<Response> => {
      signals.push(request.signal);
      if (signals.length > 1) return ok(request);
      return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason));
      });
    });
    const run = loader(fetchMock);
    const navigation = new AbortController();
    const abandoned = run(false, navigation.signal);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    navigation.abort();
    expect(signals[0]?.aborted).toBe(true);
    await abandoned;
    expect((await run(false, new AbortController().signal)).kind).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("a run that is already abandoned makes no request", async () => {
    const fetchMock = vi.fn(ok);
    const navigation = new AbortController();
    navigation.abort();
    expect((await loader(fetchMock)(false, navigation.signal)).kind).toBe("error");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("an abort after a run finished cancels nothing", async () => {
    const fetchMock = vi.fn(ok);
    const run = loader(fetchMock);
    const first = new AbortController();
    expect((await run(false, first.signal)).kind).toBe("ok");
    const second = run(false, new AbortController().signal);
    first.abort();
    expect((await second).kind).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("a result carries the session that produced it", async () => {
    expect((await loader(vi.fn(ok), "t", () => 7)(false)).session).toBe(7);
  });

  test("a 401 returns to signed out", async () => {
    const fetchMock = vi.fn(
      respond(401, JSON.stringify({ code: "unauthenticated" }), "application/problem+json"),
    );
    expect(await loader(fetchMock)(false)).toEqual({ kind: "signed_out", session: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("failures are reported after one request: a known problem code, else request_error", async () => {
    const cases = [
      [
        respond(500, JSON.stringify({ code: "internal" }), "application/problem+json"),
        { kind: "problem", code: "internal" },
      ],
      [respond(502, "<h1>Bad Gateway</h1>", "text/html"), { kind: "request_error" }],
      [
        respond(500, JSON.stringify({ code: "teapot" }), "application/json"),
        { kind: "request_error" },
      ],
      [
        async (_r: Request): Promise<Response> => {
          throw new TypeError("Failed to fetch");
        },
        { kind: "request_error" },
      ],
    ] as const;
    for (const [fetchImpl, state] of cases) {
      const fetchMock = vi.fn(fetchImpl);
      expect(await loader(fetchMock)(false)).toEqual({ kind: "error", state, session: 0 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test("an offline navigation still makes its one request and reaches the request error", async () => {
    const fetchMock = vi.fn(async (_r: Request): Promise<Response> => {
      throw new TypeError("Failed to fetch");
    });
    onlineManager.setOnline(false);
    try {
      expect(await loader(fetchMock)(false)).toEqual({
        kind: "error",
        state: { kind: "request_error" },
        session: 0,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      onlineManager.setOnline(true);
    }
  }, 5000);
});
