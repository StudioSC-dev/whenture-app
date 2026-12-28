import { MutationObserver, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApiClient } from "../src/api/client.ts";
import { ApiRequestError } from "../src/api/month.ts";
import { listTrips, sendTripWrite, type TripList, TripReadError } from "../src/api/trips.ts";
import {
  FIRST_RETRY_DELAY_MS,
  isWorthRetrying,
  LOAD_RETRIES,
  queryClient,
  SECOND_RETRY_DELAY_MS,
} from "../src/query-client.ts";
import { createSaver, type SaveState, SEND_TIMEOUT_MS } from "../src/routes/trips/saving.ts";

/*
 * AC1: loads try again, saves never do. A fake fetch answers each request from a script, and fake
 * timers move the clock, so every wait is exact.
 */

/** The read time limit in `src/api/trips.ts` (`READ_TIMEOUT_MS`). */
const READ_LIMIT_MS = 30_000;

/** What the fake server does with one request: answer with a status, fail, or never answer. */
type Reply = number | "network" | "timeout";

const TRIPS: TripList = { trips: [], nextCursor: null };

/** A typed API client over a fake fetch that takes the next reply for every request. */
function fakeServer(replies: Reply[]) {
  const requests: Request[] = [];
  const fetch = async (request: Request): Promise<Response> => {
    requests.push(request);
    const reply = replies.shift();
    if (reply === undefined) throw new Error("sent more often than scripted");
    if (reply === "network") throw new TypeError("Failed to fetch");
    if (reply === "timeout") {
      // Never answers: only the client's own time limit (its signal) ends it.
      return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason));
      });
    }
    const body = reply === 200 ? TRIPS : { code: "problem" };
    return new Response(JSON.stringify(body), {
      status: reply,
      headers: { "Content-Type": "application/json" },
    });
  };
  const api = createApiClient({
    baseUrl: "http://api.test",
    getToken: () => "token",
    onUnauthorized: () => {},
    fetch,
  });
  return { api, requests };
}

let key = 0;

/** The trip list as the trips screen loads it, through the app's query client. */
function loadTrips(api: ReturnType<typeof fakeServer>["api"]) {
  const observer = new QueryObserver(queryClient, {
    queryKey: ["query-retry", key++],
    queryFn: ({ signal }) => listTrips(api, signal),
  });
  const unsubscribe = observer.subscribe(() => {});
  return { result: () => observer.getCurrentResult(), unsubscribe };
}

/** Moves the fake clock and lets every promise that was waiting on it settle. */
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  // The native `AbortSignal.timeout` does not follow fake timers, so build it on `setTimeout`.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
    return controller.signal;
  });
});

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a load that fails may be tried again", () => {
  test("a load that fails with a network error, then succeeds, shows the data after two attempts", async () => {
    const server = fakeServer(["network", 200]);
    const load = loadTrips(server.api);
    await pass(0);
    expect(server.requests).toHaveLength(1);
    expect(load.result().status).toBe("pending");
    await pass(FIRST_RETRY_DELAY_MS);
    expect(server.requests).toHaveLength(2);
    expect(load.result().status).toBe("success");
    expect(load.result().data).toEqual(TRIPS);
    expect(load.result().isError).toBe(false);
    load.unsubscribe();
  });

  const failures: [string, Reply, number | null][] = [
    ["a network error", "network", null],
    ["a timeout (the client's own time limit)", "timeout", null],
    ...[500, 502, 503, 504, 599].map((s): [string, Reply, number] => [`a ${s}`, s, s]),
  ];

  test.each(failures)(
    "a load that keeps failing with %s is tried exactly 3 times, after about 1 s and then 3 s, and then shows the error state",
    async (_name, reply, status) => {
      const server = fakeServer([reply, reply, reply]);
      const load = loadTrips(server.api);
      // How long one attempt takes before it fails.
      const attempt = reply === "timeout" ? READ_LIMIT_MS : 0;
      await pass(0);
      expect(server.requests).toHaveLength(1);
      if (reply === "timeout") {
        await pass(READ_LIMIT_MS - 1);
        expect(load.result().failureCount).toBe(0);
        await pass(1);
      }
      expect(load.result().failureCount).toBe(1);
      // The second try waits about 1 s, not less.
      await pass(FIRST_RETRY_DELAY_MS - 1);
      expect(server.requests).toHaveLength(1);
      await pass(1);
      expect(server.requests).toHaveLength(2);
      await pass(attempt);
      expect(load.result().failureCount).toBe(2);
      // The third try waits about 3 s, not less.
      await pass(SECOND_RETRY_DELAY_MS - 1);
      expect(server.requests).toHaveLength(2);
      await pass(1);
      expect(server.requests).toHaveLength(3);
      await pass(attempt);
      // Nothing more, however long it waits: the route shows its error state.
      await pass(10 * 60_000);
      expect(server.requests).toHaveLength(3);
      const result = load.result();
      expect(result.status).toBe("error");
      expect(result.isError).toBe(true);
      expect(result.failureCount).toBe(1 + LOAD_RETRIES);
      expect(result.error).toBeInstanceOf(TripReadError);
      expect((result.error as TripReadError).status).toBe(status);
      load.unsubscribe();
    },
  );

  test.each([400, 401, 403, 404, 409, 410, 422, 499])(
    "a load answered with %i is sent exactly once and shows the error state",
    async (status) => {
      const server = fakeServer([status, status, status]);
      const load = loadTrips(server.api);
      await pass(10 * 60_000);
      expect(server.requests).toHaveLength(1);
      const result = load.result();
      expect(result.status).toBe("error");
      expect(result.failureCount).toBe(1);
      expect((result.error as TripReadError).status).toBe(status);
      load.unsubscribe();
    },
  );

  test("only an error that carries no answer or a 5xx is worth another try", () => {
    expect(isWorthRetrying(new TripReadError(null, null))).toBe(true);
    expect(isWorthRetrying(new TripReadError(503, null))).toBe(true);
    expect(isWorthRetrying(new ApiRequestError(null, null))).toBe(true);
    expect(isWorthRetrying(new ApiRequestError(502, null))).toBe(true);
    for (const status of [200, 301, 400, 401, 404, 429, 499, 600]) {
      expect(isWorthRetrying(new TripReadError(status, null)), String(status)).toBe(false);
      expect(isWorthRetrying(new ApiRequestError(status, null)), String(status)).toBe(false);
    }
    // Anything else is a mistake that a second try will not mend.
    expect(isWorthRetrying(new Error("bad input"))).toBe(false);
    expect(isWorthRetrying(new TypeError("Failed to fetch"))).toBe(false);
    expect(isWorthRetrying({ status: 503 })).toBe(false);
    expect(isWorthRetrying(Object.assign(new Error("odd"), { status: "503" }))).toBe(false);
    expect(isWorthRetrying(null)).toBe(false);
  });
});

describe("a save is never sent again by itself", () => {
  const body = { id: "0193c6a0-0000-7000-8000-000000000001", title: "Tokyo" };

  test.each(["network", "timeout", 500, 503] as Reply[])(
    "a save through the query client that fails with %s is sent exactly once and ends in its error state",
    async (reply) => {
      const server = fakeServer([reply, reply, reply]);
      const observer = new MutationObserver(queryClient, {
        mutationFn: async () => {
          const answer = await sendTripWrite(
            server.api,
            { kind: "create", body },
            "key-1",
            AbortSignal.timeout(SEND_TIMEOUT_MS),
          );
          // The error a load would try again, so only the mutation setting stops a second send.
          throw new TripReadError(answer.status, answer.code);
        },
      });
      const done = observer.mutate().catch(() => {});
      await pass(10 * 60_000);
      await done;
      expect(server.requests).toHaveLength(1);
      expect(observer.getCurrentResult().status).toBe("error");
      expect(observer.getCurrentResult().failureCount).toBe(1);
    },
  );

  test.each(["network", "timeout", 500, 502, 503, 504, 599] as Reply[])(
    "a trip save that fails with %s is sent exactly once and shows the save-failed state",
    async (reply) => {
      const server = fakeServer([reply, reply, reply]);
      const states: SaveState<unknown>[] = [];
      // Wired as `use-saver.ts` wires it.
      const saver = createSaver({
        send: (write: { kind: "create"; body: typeof body }, key, signal) =>
          sendTripWrite(server.api, write, key, signal),
        reread: async () => true,
        onSaved: () => {},
        onChange: (state) => states.push(state),
        online: () => true,
        now: () => Date.now(),
        uptime: () => Date.now(),
        timeoutMs: SEND_TIMEOUT_MS,
      });
      const saving = saver.save(() => ({ kind: "create", body }));
      await pass(10 * 60_000);
      await saving;
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]?.method).toBe("POST");
      expect(states.map((state) => state.phase)).toEqual(["saving", "unknown"]);
      expect(states.at(-1)).toMatchObject({ phase: "unknown", retry: true });
    },
  );
});

describe("nothing else in the query client changes", () => {
  test("loads still never refetch on focus or reconnect and are stale at once; saves have no retry", () => {
    const { queries, mutations } = queryClient.getDefaultOptions();
    expect(queries?.refetchOnWindowFocus).toBe(false);
    expect(queries?.refetchOnReconnect).toBe(false);
    expect(queries?.staleTime).toBe(0);
    expect(mutations?.retry).toBe(false);
    expect(Object.keys(queries ?? {}).sort()).toEqual([
      "refetchOnReconnect",
      "refetchOnWindowFocus",
      "retry",
      "retryDelay",
      "staleTime",
    ]);
    expect(Object.keys(mutations ?? {})).toEqual(["retry"]);
  });
});
