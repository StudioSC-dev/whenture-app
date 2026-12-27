import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApiClient } from "../../src/api/client.ts";
import { CloudGate } from "../../src/auth/CloudGate.tsx";
import { ANSWER_LIMIT_MS, createCloudSession } from "../../src/auth/cloud-session.ts";
import {
  authHeaders,
  cookieMarker,
  createSessionAnswers,
  isCookieMarker,
} from "../../src/auth/cookie-session.ts";
import { takeSignInError } from "../../src/auth/sign-in-error.ts";
import { createTokenStore } from "../../src/auth/token-store.ts";
import { wireSession } from "../../src/session.ts";

/*
 * AC6 and AC8, the web app's side, with the real token store, query client and `wireSession`. The
 * server is a queue of requests that each test answers when, and in the order, it wants.
 */

const ONE = "0195f3a0-0000-7000-8000-000000000001";
const TWO = "0195f3a0-0000-7000-8000-000000000002";
const MONTH = "/v1/destinations/{destinationId}/month" as const;
const month = {
  path: { destinationId: ONE },
  query: { month: "2027-02", cabin: "economy", origin: "MNL" },
} as const;

/** The trips screen's session check. Its module reads the page's origin as it loads. */
async function tripsCheck() {
  vi.stubGlobal("window", { location: { origin: "https://app.example.test" } });
  try {
    return (await import("../../src/routes/trips/Trips.tsx")).fetchMe;
  } finally {
    vi.unstubAllGlobals();
  }
}

const me = (userId: string) => Response.json({ userId });
const status = (code: number) => new Response(null, { status: code });

interface Asked {
  path: string;
  headers: Headers;
  answer(response: Response): void;
  fail(error: Error): void;
}

function setup() {
  const tokens = createTokenStore();
  const answers = createSessionAnswers();
  const asked: Asked[] = [];
  const ask = (path: string, headers: Headers) =>
    new Promise<Response>((answer, fail) => {
      asked.push({ path, headers, answer, fail });
    });
  const session = createCloudSession({
    tokens,
    answers,
    fetch: (path, init) => ask(path, new Headers(init.headers)),
  });
  const queryClient = new QueryClient();
  const reload = vi.fn(async () => {});
  const told = vi.fn();
  const client = createApiClient({
    baseUrl: "https://app.example.test",
    getToken: tokens.get,
    onUnauthorized: () => {
      tokens.clear();
      queryClient.clear();
    },
    answers,
    fetch: (request) => ask(new URL(request.url).pathname, request.headers),
  });
  const screen = () =>
    renderToStaticMarkup(createElement(CloudGate, { session }, "the app's screens"));
  /** The newest request the page sent. */
  const last = () => {
    const request = asked.at(-1);
    if (!request) throw new Error("nothing was asked");
    return request;
  };
  const cache = {
    fill: () => queryClient.setQueryData(["trips"], ["a trip"]),
    get: () => queryClient.getQueryData(["trips"]),
  };
  return {
    tokens,
    session,
    asked,
    client,
    queryClient,
    reload,
    told,
    screen,
    last,
    cache,
    wire() {
      wireSession(tokens, queryClient, { invalidate: reload });
      tokens.subscribe(told);
    },
    /** Opens as `userId`, then starts counting what the app is told. */
    async openAs(userId: string) {
      const opened = session.open();
      last().answer(me(userId));
      await opened;
      this.wire();
      cache.fill();
    },
    /** One check, answered at once. */
    async checked(response: Response) {
      const done = session.check();
      last().answer(response);
      return (await done).kind;
    },
  };
}

type Setup = ReturnType<typeof setup>;

/** What "nothing changed" means: cache, route, generation and subscribers. */
async function unchanged(s: Setup, act: () => Promise<unknown>) {
  const before = { token: s.tokens.get(), generation: s.tokens.generation() };
  s.cache.fill();
  s.reload.mockClear();
  s.told.mockClear();
  await act();
  expect(s.cache.get()).toEqual(["a trip"]);
  expect(s.reload).not.toHaveBeenCalled();
  expect(s.told).not.toHaveBeenCalled();
  expect({ token: s.tokens.get(), generation: s.tokens.generation() }).toEqual(before);
}

describe("only a real answer changes the screen: the credential", () => {
  test("a cookie session sends no Authorization header; a pasted bearer does", async () => {
    expect(authHeaders(cookieMarker(ONE))).toEqual({});
    expect(authHeaders("abc.def")).toEqual({ Authorization: "Bearer abc.def" });
    expect(isCookieMarker(cookieMarker(ONE))).toBe(true);
    expect(isCookieMarker("abc.def")).toBe(false);
    expect(isCookieMarker(null)).toBe(false);

    const s = setup();
    await s.openAs(ONE);
    expect(s.last().headers.has("Authorization")).toBe(false);
    void s.client.GET(MONTH, { params: month });
    await vi.waitFor(() => expect(s.last().path).toContain("/month"));
    expect(s.last().headers.has("Authorization")).toBe(false);
  });
});

describe("only a real answer changes the screen: who is signed in", () => {
  test("the same user again changes nothing", async () => {
    const s = setup();
    await s.openAs(ONE);
    await unchanged(s, async () => expect(await s.checked(me(ONE))).toBe("signed-in"));
  });

  test("a different user empties the cache and reloads the route", async () => {
    const s = setup();
    await s.openAs(ONE);
    await s.checked(me(TWO));
    expect(s.tokens.get()).toBe(cookieMarker(TWO));
    expect(s.cache.get()).toBeUndefined();
    expect(s.reload).toHaveBeenCalledTimes(1);
  });

  test("a 401 empties the cache and shows the sign-in screen", async () => {
    const s = setup();
    await s.openAs(ONE);
    await s.checked(status(401));
    expect(s.tokens.get()).toBeNull();
    expect(s.cache.get()).toBeUndefined();
    expect(s.reload).not.toHaveBeenCalled();
  });

  test("a 401 to any other request does the same", async () => {
    const s = setup();
    await s.openAs(ONE);
    const call = s.client.GET(MONTH, { params: month });
    await vi.waitFor(() => expect(s.last().path).toContain("/month"));
    s.last().answer(status(401));
    await call;
    expect(s.tokens.get()).toBeNull();
    expect(s.cache.get()).toBeUndefined();
  });

  test("a confirmed sign-out empties the cache", async () => {
    const s = setup();
    await s.openAs(ONE);
    const done = s.session.signOut();
    expect(s.last().path).toBe("/v1/auth/sign-out");
    expect(s.tokens.get()).toBe(cookieMarker(ONE));
    s.last().answer(status(204));
    expect(await done).toBe(true);
    expect(s.tokens.get()).toBeNull();
    expect(s.cache.get()).toBeUndefined();
  });
});

describe("only a real answer changes the screen: late answers", () => {
  /** A request of the app, on its way. */
  async function call(s: Setup) {
    const before = s.asked.length;
    const done = s.client.GET(MONTH, { params: month });
    await vi.waitFor(() => expect(s.asked.length).toBe(before + 1));
    const request = s.last();
    return async (response: Response) => {
      request.answer(response);
      await done;
    };
  }

  test("after a switch, a 401 and a /v1/me answer from before it change nothing", async () => {
    for (const old of [me(ONE), status(401), status(500)]) {
      const s = setup();
      await s.openAs(ONE);
      const lateCall = await call(s);
      const lateCheck = s.session.check();
      const asked = s.last();
      await s.checked(me(TWO));
      expect(s.tokens.get()).toBe(cookieMarker(TWO));
      await unchanged(s, async () => {
        await lateCall(status(401));
        asked.answer(old);
        // It was overtaken, so it gives the newer check's answer.
        expect(await lateCheck).toEqual({ kind: "signed-in", userId: TWO });
      });
    }
  });

  test("a late 401 after the same user signed in again changes nothing", async () => {
    const s = setup();
    await s.openAs(ONE);
    const late = await call(s);
    await s.checked(me(ONE));
    await unchanged(s, () => late(status(401)));
  });

  test("a 401 to the traveler before does not sign out the next, even when sent after the check", async () => {
    const s = setup();
    await s.openAs(ONE);
    const check = s.session.check();
    const asked = s.last();
    const late = await call(s);
    asked.answer(me(TWO));
    await check;
    expect(s.tokens.get()).toBe(cookieMarker(TWO));
    await unchanged(s, () => late(status(401)));
  });

  test("a 401 to a request sent after the newest good check still signs out", async () => {
    const s = setup();
    await s.openAs(ONE);
    await s.checked(me(ONE));
    await (await call(s))(status(401));
    expect(s.tokens.get()).toBeNull();
  });

  test("a check that started later but did not succeed does not excuse a 401", async () => {
    const s = setup();
    await s.openAs(ONE);
    const late = await call(s);
    await s.checked(status(500));
    await late(status(401));
    expect(s.tokens.get()).toBeNull();
  });

  test("the trips screen's own check counts as the newer one", async () => {
    const fetchMe = await tripsCheck();
    const s = setup();
    await s.openAs(ONE);
    const front = s.session.check();
    const late = s.last();
    const trips = fetchMe(cookieMarker(ONE), new AbortController().signal, s.session);
    expect(s.last()).not.toBe(late);
    s.last().answer(me(ONE));
    expect(await trips).toEqual({ kind: "ok", userId: ONE });
    await unchanged(s, async () => {
      late.answer(status(401));
      await front;
    });
  });

  test("the trips screen's check still signs out on a 401, and a failed one changes nothing", async () => {
    const fetchMe = await tripsCheck();
    const s = setup();
    await s.openAs(ONE);
    const ask = () => fetchMe(cookieMarker(ONE), new AbortController().signal, s.session);
    await unchanged(s, async () => {
      const failed = ask();
      s.last().answer(status(500));
      expect(await failed).toEqual({ kind: "error" });
    });
    const refused = ask();
    s.last().answer(status(401));
    expect(await refused).toEqual({ kind: "error" });
    expect(s.tokens.get()).toBeNull();
  });

  test("a failed check at the front does not spoil the trips screen's good answer", async () => {
    const fetchMe = await tripsCheck();
    const s = setup();
    await s.openAs(ONE);
    const trips = fetchMe(cookieMarker(ONE), new AbortController().signal, s.session);
    const asked = s.last();
    await unchanged(s, async () => {
      await s.checked(status(500));
      asked.answer(me(ONE));
      expect(await trips).toEqual({ kind: "ok", userId: ONE });
    });
  });

  test("a late 200 after a confirmed sign-out brings nobody back", async () => {
    const s = setup();
    await s.openAs(ONE);
    const check = s.session.check();
    const asked = s.last();
    const out = s.session.signOut();
    s.last().answer(status(204));
    expect(await out).toBe(true);
    asked.answer(me(ONE));
    await check;
    expect(s.tokens.get()).toBeNull();
  });

  test("a late 200 after a 401 to a newer request brings nobody back", async () => {
    const s = setup();
    await s.openAs(ONE);
    const check = s.session.check();
    const asked = s.last();
    await (await call(s))(status(401));
    expect(s.tokens.get()).toBeNull();
    asked.answer(me(ONE));
    await check;
    expect(s.tokens.get()).toBeNull();
  });
});

/** Every answer that is not one, as the server or the network would give it. */
const NOT_AN_ANSWER: [string, (asked: Asked) => void][] = [
  ["a 500", (a) => a.answer(status(500))],
  ["a network error", (a) => a.fail(new TypeError("Failed to fetch"))],
  ["a 403", (a) => a.answer(status(403))],
  ["a 204", (a) => a.answer(status(204))],
  ["a 404", (a) => a.answer(status(404))],
  ["a body that is not JSON", (a) => a.answer(new Response("<!doctype html>"))],
  ["a body of null", (a) => a.answer(Response.json(null))],
  ["a body with no user", (a) => a.answer(Response.json({}))],
  ["a user id that is no id", (a) => a.answer(Response.json({ userId: "somebody" }))],
  ["no answer in time", () => {}],
  ["a body that stalls", (a) => a.answer(new Response(new ReadableStream()))],
];

describe("only a real answer changes the screen: no answer", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  test.each(NOT_AN_ANSWER)(
    "%s on opening shows that Whenture can't be reached, until Try again works",
    async (_name, give) => {
      const s = setup();
      const opened = s.session.open();
      expect(s.screen()).toContain("Opening Whenture");
      give(s.last());
      await vi.advanceTimersByTimeAsync(ANSWER_LIMIT_MS);
      await opened;
      const shown = s.screen();
      expect(shown).toContain("Whenture can&#x27;t be reached");
      expect(shown).toContain("Try again");
      expect(shown).not.toContain("the app&#x27;s screens");
      expect(shown).not.toContain("Continue to sign-in");
      expect(s.tokens.get()).toBeNull();

      const again = s.session.open();
      expect(s.screen()).toContain("Opening Whenture");
      s.last().answer(me(ONE));
      await again;
      expect(s.screen()).toBe("the app&#x27;s screens");
      expect(s.tokens.get()).toBe(cookieMarker(ONE));
    },
  );

  test.each(NOT_AN_ANSWER)("%s back at the front changes nothing", async (_name, give) => {
    const s = setup();
    await s.openAs(ONE);
    await unchanged(s, async () => {
      const check = s.session.check();
      give(s.last());
      await vi.advanceTimersByTimeAsync(ANSWER_LIMIT_MS);
      expect(await check).toEqual({ kind: "unknown" });
    });
    expect(s.session.opening()).toBe("ready");
  });

  test("the limit is 30 seconds, and an answer just before it still counts", async () => {
    expect(ANSWER_LIMIT_MS).toBe(30_000);
    const s = setup();
    const opened = s.session.open();
    await vi.advanceTimersByTimeAsync(ANSWER_LIMIT_MS - 1);
    expect(s.session.opening()).toBe("opening");
    s.last().answer(me(ONE));
    await opened;
    expect(s.session.opening()).toBe("ready");
  });

  test("a 401 on opening hands over to the sign-in screen", async () => {
    const s = setup();
    const opened = s.session.open();
    s.last().answer(status(401));
    await opened;
    expect(s.session.opening()).toBe("ready");
    expect(s.tokens.get()).toBeNull();
  });
});

describe("sign-out ends the session", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  test.each([
    ["a lost answer", (a: Asked) => a.fail(new TypeError("Failed to fetch"))],
    ["no answer in time", () => {}],
    ["a 500", (a: Asked) => a.answer(status(500))],
    ["a 403", (a: Asked) => a.answer(status(403))],
    ["a 200", (a: Asked) => a.answer(status(200))],
  ] as [string, (a: Asked) => void][])(
    "%s leaves everything as it is; trying again and getting 204 signs out",
    async (_name, give) => {
      const s = setup();
      await s.openAs(ONE);
      await unchanged(s, async () => {
        const out = s.session.signOut();
        give(s.last());
        await vi.advanceTimersByTimeAsync(ANSWER_LIMIT_MS);
        expect(await out).toBe(false);
      });
      const again = s.session.signOut();
      s.last().answer(status(204));
      expect(await again).toBe(true);
      expect(s.tokens.get()).toBeNull();
    },
  );

  test("after a lost answer, a 401 to a later check also shows the sign-in screen", async () => {
    const s = setup();
    await s.openAs(ONE);
    const out = s.session.signOut();
    s.last().fail(new TypeError("Failed to fetch"));
    expect(await out).toBe(false);
    expect(await s.checked(status(401))).toBe("signed-out");
    expect(s.tokens.get()).toBeNull();
  });
});

describe("sign_in_error becomes a message and leaves the URL", () => {
  test.each([
    ["/?sign_in_error=cancelled", "/", /cancelled/],
    ["/a/b?x=a%20b&sign_in_error=expired&y=1+2#part", "/a/b?x=a%20b&y=1+2#part", /too long/],
    ["/?sign_in_error=failed#sign_in_error=x", "/#sign_in_error=x", /didn't work/],
    ["/?sign_in_error=unavailable&sign_in_error=failed", "/", /can't be reached/],
    ["/?sign_in_error=unknown_user", "/", /isn't one of the travelers/],
    ["/?sign_in_error=something-new", "/", /didn't work/],
    ["/?sign_in_error=constructor", "/", /didn't work/],
    ["/?sign_in_error", "/", /didn't work/],
    ["/?q=what?&sign_in_error=failed", "/?q=what?", /didn't work/],
  ])("%s", (href, clean, message) => {
    const taken = takeSignInError(href);
    expect(taken.href).toBe(clean);
    expect(taken.message).toMatch(message);
  });

  test("a URL without one is left alone", () => {
    for (const href of ["/", "/a?x=1#part", "/?my_sign_in_error=failed", "/?a?b#c#d"]) {
      expect(takeSignInError(href)).toEqual({ message: null, href });
    }
  });
});
