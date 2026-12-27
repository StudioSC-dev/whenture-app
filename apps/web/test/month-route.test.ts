import { onlineManager, QueryClient } from "@tanstack/react-query";
import { describe, expect, test, vi } from "vitest";
import { createApiClient } from "../src/api/client.ts";
import { ApiRequestError, fetchMonth } from "../src/api/month.ts";
import {
  MonthInputError,
  parseMonthPath,
  parseMonthQuery,
  resolveMonthContract,
} from "../src/month-contract.ts";
import { loadMonth } from "../src/routes/month-loader.ts";

const ID = "0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e3f";
const VALID = { month: "2027-02", origin: "MNL", cabin: "economy" };

describe("month route validates its inputs and requests the month once", () => {
  test("valid inputs resolve to exactly the request to make", () => {
    expect(resolveMonthContract({ destinationId: ID }, VALID)).toEqual({
      ok: true,
      request: { path: { destinationId: ID }, query: VALID },
    });
  });

  test("invalid search inputs name the fields at fault", () => {
    expect(resolveMonthContract({ destinationId: ID }, { ...VALID, month: "2027-13" })).toEqual({
      ok: false,
      fields: ["month"],
    });
    expect(resolveMonthContract({ destinationId: ID }, { ...VALID, cabin: "steerage" })).toEqual({
      ok: false,
      fields: ["cabin"],
    });
    expect(resolveMonthContract({ destinationId: ID }, { month: "2027-02" })).toEqual({
      ok: false,
      fields: ["cabin", "origin"],
    });
    expect(resolveMonthContract({ destinationId: ID }, { ...VALID, month: 2027 })).toEqual({
      ok: false,
      fields: ["month"],
    });
  });

  test("an invalid destination id is rejected", () => {
    expect(resolveMonthContract({ destinationId: "not-a-uuid" }, VALID)).toEqual({
      ok: false,
      fields: ["destinationId"],
    });
  });

  test("an invalid id and invalid search inputs are both reported", () => {
    expect(resolveMonthContract({ destinationId: "x" }, { month: "bad" })).toEqual({
      ok: false,
      fields: ["destinationId", "month", "cabin", "origin"],
    });
  });

  function clientWith(fetchMock: (request: Request) => Promise<Response>) {
    return createApiClient({
      baseUrl: "http://localhost",
      getToken: () => "t",
      onUnauthorized: () => {},
      fetch: fetchMock,
    });
  }
  const request = {
    path: { destinationId: ID },
    query: { month: "2027-02", origin: "MNL", cabin: "economy" } as const,
  };

  test("fetchMonth makes one request to the month path with the query values", async () => {
    const fetchMock = vi.fn(
      async (_r: Request) =>
        new Response(JSON.stringify({ destinationId: ID, days: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await fetchMonth(clientWith(fetchMock), request);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0]?.[0].url ?? "");
    expect(url.pathname).toBe(`/v1/destinations/${ID}/month`);
    expect(Object.fromEntries(url.searchParams)).toEqual(VALID);
  });

  /** The error a promise rejects with, as unknown until narrowed. */
  async function failure(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error: unknown) {
      return error;
    }
    throw new Error("expected the promise to reject");
  }

  function apiError(error: unknown): ApiRequestError {
    if (!(error instanceof ApiRequestError))
      throw new Error(`not an ApiRequestError: ${String(error)}`);
    return error;
  }

  const respond = (status: number, body: string, type: string) => async () =>
    new Response(body, { status, headers: { "Content-Type": type } });

  test("a 404 problem keeps its code", async () => {
    const error = apiError(
      await failure(
        fetchMonth(
          clientWith(
            respond(
              404,
              JSON.stringify({ title: "x", status: 404, code: "not_found" }),
              "application/problem+json",
            ),
          ),
          request,
        ),
      ),
    );
    expect([error.status, error.problemCode]).toEqual([404, "not_found"]);
  });

  test("a 502 without a problem body, an unknown code and a network failure have no code", async () => {
    const badGateway = apiError(
      await failure(
        fetchMonth(clientWith(respond(502, "<h1>Bad Gateway</h1>", "text/html")), request),
      ),
    );
    expect([badGateway.status, badGateway.problemCode]).toEqual([502, null]);

    const unknown = apiError(
      await failure(
        fetchMonth(
          clientWith(respond(500, JSON.stringify({ code: "teapot" }), "application/json")),
          request,
        ),
      ),
    );
    expect([unknown.status, unknown.problemCode]).toEqual([500, null]);

    const network = apiError(
      await failure(
        fetchMonth(
          clientWith(async () => {
            throw new TypeError("Failed to fetch");
          }),
          request,
        ),
      ),
    );
    expect([network.status, network.problemCode]).toEqual([null, null]);
  });

  test("the route's param and search parsers throw a typed input error", () => {
    expect(parseMonthPath({ destinationId: ID })).toEqual({ destinationId: ID });
    expect(parseMonthQuery(VALID)).toEqual(VALID);
    expect(() => parseMonthPath({ destinationId: "nope" })).toThrow(MonthInputError);
    expect(() => parseMonthQuery({ ...VALID, cabin: "steerage" })).toThrow(MonthInputError);
  });

  describe("loader", () => {
    const ok = respond(200, JSON.stringify({ destinationId: ID, days: [] }), "application/json");
    function loader(
      fetchMock: (r: Request) => Promise<Response>,
      token: string | null = "t",
      getGeneration: () => number = () => 0,
    ) {
      const queryClient = new QueryClient();
      const client = clientWith(fetchMock);
      const run = () =>
        loadMonth(
          { client, queryClient, getToken: () => token, getGeneration },
          request.path,
          request.query,
        );
      return { run, queryClient };
    }

    test("with no bearer it makes no request", async () => {
      const fetchMock = vi.fn(ok);
      expect(await loader(fetchMock, null).run()).toEqual({ kind: "signed_out", session: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test("each run makes exactly one request, even for the same inputs (one request per navigation)", async () => {
      const fetchMock = vi.fn(ok);
      const { run } = loader(fetchMock);
      expect((await run()).kind).toBe("ok");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((await run()).kind).toBe("ok");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test("a failure is reported after one request, with no retry", async () => {
      const fetchMock = vi.fn(
        respond(404, JSON.stringify({ code: "not_found" }), "application/problem+json"),
      );
      expect(await loader(fetchMock).run()).toEqual({
        kind: "error",
        state: { kind: "problem", code: "not_found" },
        session: 0,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test("a 401 returns to signed out", async () => {
      const fetchMock = vi.fn(
        respond(401, JSON.stringify({ code: "unauthenticated" }), "application/problem+json"),
      );
      expect(await loader(fetchMock).run()).toEqual({ kind: "signed_out", session: 0 });
    });

    test("a result carries the session that produced it", async () => {
      expect((await loader(vi.fn(ok), "t", () => 7).run()).session).toBe(7);
    });

    test("an offline navigation still makes its one request and reaches the request error", async () => {
      const fetchMock = vi.fn(async (_r: Request) => {
        throw new TypeError("Failed to fetch");
      });
      onlineManager.setOnline(false);
      try {
        const result = await loader(fetchMock).run();
        expect(result).toEqual({ kind: "error", state: { kind: "request_error" }, session: 0 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        onlineManager.setOnline(true);
      }
    }, 5000);
  });
});
