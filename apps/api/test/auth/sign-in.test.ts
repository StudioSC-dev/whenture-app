import { FakeSignIn } from "@whenture/ports/fakes";
import { afterAll, describe, expect, it } from "vitest";
import {
  APP_ORIGIN,
  ATTEMPT,
  authHarness,
  type Browser,
  deletion,
  encodeAttempt,
  expectFailure,
  expectPolicy,
  ISSUER,
  SESSION,
  setCookies,
  sha256,
  type Traveler,
  UNREACHABLE_URL,
} from "./harness.ts";

/*
 * AC3 and AC4: the sign-in and callback routes of the real cloud app on Postgres 18, with a fake
 * sign-in service that accepts each code once.
 */

const h = authHarness();
afterAll(() => h.close());

const named = (res: Response, name: string) => setCookies(res).filter((c) => c.name === name);

describe("sign-in creates our session", () => {
  it("a known traveler gets one session cookie, one row holding only its hash, and their page", async () => {
    const traveler = await h.traveler();
    const browser = h.browser();
    const start = await browser.request("/v1/auth/sign-in?return_to=%2Ftrips%3Fx%3D1%23part");
    expect(start.status).toBe(303);
    expectPolicy(start);
    expect(start.headers.get("Location")).toMatch(new RegExp(`^${FakeSignIn.URL}\\?`));
    const [attempt, ...more] = setCookies(start);
    expect(more).toEqual([]);
    expect(attempt?.name).toBe(ATTEMPT);
    expect(attempt?.attributes).toEqual([
      "HttpOnly",
      "Max-Age=600",
      "Path=/",
      "SameSite=Lax",
      "Secure",
    ]);

    const state = new URL(start.headers.get("Location") ?? "").searchParams.get("state") ?? "";
    const res = await browser.callback({ code: h.service.grant(traveler), state });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(`${APP_ORIGIN}/trips?x=1#part`);
    expectPolicy(res);
    expect(setCookies(res)).toHaveLength(2);
    expect(named(res, ATTEMPT)).toEqual([deletion(ATTEMPT)]);
    const [session] = named(res, SESSION);
    expect(session?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(session?.attributes).toEqual([
      "HttpOnly",
      `Max-Age=${180 * 24 * 60 * 60}`,
      "Path=/",
      "SameSite=Lax",
      "Secure",
    ]);

    const value = session?.value ?? "";
    const rows = await h.sessions(traveler);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash).toBe(sha256(value));
    expect(rows[0]?.row).not.toContain(value);
    expect(rows[0]?.last_renewed_at).toBe(rows[0]?.created_at);
    const [life] = await h.owner<{ exact: boolean }[]>`
      SELECT expires_at - created_at = interval '720 hours' AS exact FROM app.auth_session
      WHERE token_hash = ${sha256(value)}`;
    expect(life?.exact).toBe(true);
    // Only the session cookie is left, and it is enough.
    expect([...browser.cookies.keys()]).toEqual([SESSION]);
    expect(await browser.me()).toBe(traveler.id);
  });

  it("signing in again replaces the old session, and a made-up cookie is never adopted", async () => {
    const traveler = await h.traveler();
    const browser = h.browser();
    const first = await h.signIn(browser, traveler);
    const second = await h.signIn(browser, traveler);
    expect(second).not.toBe(first);
    expect((await h.sessions(traveler)).map((r) => r.token_hash)).toEqual([sha256(second)]);
    const old = h.browser();
    old.cookies.set(SESSION, first);
    expect(await old.me()).toBe(401);

    const planted = h.browser();
    const made = "A".repeat(43);
    planted.cookies.set(SESSION, made);
    const third = await h.signIn(planted, traveler);
    expect(third).not.toBe(made);
    const thief = h.browser();
    thief.cookies.set(SESSION, made);
    expect(await thief.me()).toBe(401);
  });

  it("a session value in the URL or the body is never accepted", async () => {
    const value = await h.signIn(h.browser(), await h.traveler());
    const name = encodeURIComponent(SESSION);
    expect((await h.app.request(`/v1/me?${name}=${value}&session=${value}`)).status).toBe(401);
    const body = new URLSearchParams({ [SESSION]: value });
    const res = await h.app.request("/v1/trips", {
      method: "POST",
      body,
      headers: { Origin: APP_ORIGIN },
    });
    expect(res.status).toBe(401);
  });

  it("if the new row cannot be saved, the old session still works", async () => {
    const traveler = await h.traveler();
    const browser = h.browser();
    const old = await h.signIn(browser, traveler);
    const { state } = await browser.start();
    // Refuses new rows only; NOT VALID leaves the stored ones alone.
    await h.owner`ALTER TABLE app.auth_session
                  ADD CONSTRAINT refuse_new_rows CHECK (expires_at < 'epoch') NOT VALID`;
    try {
      const res = await browser.callback({ code: h.service.grant(traveler), state });
      expectFailure(res, "unavailable");
      expect(named(res, SESSION)).toEqual([]);
    } finally {
      await h.owner`ALTER TABLE app.auth_session DROP CONSTRAINT refuse_new_rows`;
    }
    expect(browser.cookies.get(SESSION)).toBe(old);
    expect(await browser.me()).toBe(traveler.id);
  });

  it("an expired row is gone after anybody's sign-in, and a live one stays", async () => {
    const expired = await h.traveler();
    const live = await h.traveler();
    await h.age(await h.signIn(h.browser(), expired), { created: "40 days", ends: "-1 second" });
    await h.signIn(h.browser(), live);
    await h.signIn(h.browser(), await h.traveler());
    expect(await h.sessions(expired)).toEqual([]);
    expect(await h.sessions(live)).toHaveLength(1);
  });

  describe("the return path", () => {
    const traveler = h.traveler();

    /** Signs in with `returnTo` in the attempt, and returns where the browser is sent. */
    async function landing(browser: Browser, state: string): Promise<string | null> {
      const res = await browser.callback({ code: h.service.grant(await traveler), state });
      expect(res.status).toBe(303);
      expect(named(res, SESSION)).toHaveLength(1);
      return res.headers.get("Location");
    }

    it.each([
      ["/trips/1?x=1&y=a%20b#part", "/trips/1?x=1&y=a%20b#part"],
      ["/", "/"],
      ["/a?q=%2F%2Fevil.example.test", "/a?q=%2F%2Fevil.example.test"],
      ["/v1x", "/v1x"],
      [`/${"a".repeat(1023)}`, `/${"a".repeat(1023)}`],
      ["/días", "/d%C3%ADas"],
    ])("%s is kept", async (returnTo, expected) => {
      const browser = h.browser();
      const attempt = await browser.start(returnTo);
      expect(await landing(browser, attempt.state)).toBe(`${APP_ORIGIN}${expected}`);
    });

    it.each([
      ["another site", "https://evil.example.test"],
      ["a scheme-relative address", "//evil.example.test"],
      ["a backslash", "/\\evil.example.test"],
      ["dots that resolve to two slashes", "/..//evil.example.test"],
      ["a tab after the slash", "/\t/evil.example.test"],
      ["a newline after the slash", "/\n/evil.example.test"],
      ["a tab on our own origin", "/\ttrips"],
      ["a newline on our own origin", "/\ntrips"],
      ["a carriage return on our own origin", "/\rtrips"],
      ["a path of the API", "/v1/me"],
      ["the API prefix", "/v1"],
      ["a path of the API, encoded", "/v%31/me"],
      ["dots that resolve to the API", "/x/../v1/me"],
      ["the API document, encoded", "/openapi%2Ejson"],
      ["a query that is too long", `/a?q=${"x".repeat(1020)}`],
      ["a fragment that is too long", `/a#${"x".repeat(1022)}`],
      ["letters that are too long once encoded", `/${"é".repeat(400)}`],
      ["no leading slash", "trips"],
      ["nothing", ""],
    ])("%s goes to / instead, also from the attempt cookie", async (_name, returnTo) => {
      const browser = h.browser();
      const attempt = await browser.start(returnTo);
      expect(attempt.returnTo).toBe("/");
      expect(await landing(browser, attempt.state)).toBe(`${APP_ORIGIN}/`);

      const again = await browser.start();
      browser.cookies.set(ATTEMPT, encodeAttempt({ ...again, returnTo }));
      expect(await landing(browser, again.state)).toBe(`${APP_ORIGIN}/`);

      // A failure redirect carries the path too.
      const failing = await browser.start();
      browser.cookies.set(ATTEMPT, encodeAttempt({ ...failing, returnTo }));
      expectFailure(await browser.callback({ code: "nobody", state: failing.state }), "failed");
    });

    it("the longest path still fits a 4 KB cookie", async () => {
      const browser = h.browser();
      const attempt = await browser.start(`/${"a".repeat(1023)}`);
      expect(attempt.returnTo).toHaveLength(1024);
      expect(`${ATTEMPT}=${browser.cookies.get(ATTEMPT)}`.length).toBeLessThan(4096);
    });

    it("a failure keeps the page's query and fragment and replaces an older sign_in_error", async () => {
      const browser = h.browser();
      const { state } = await browser.start("/a?x=a%20b&sign_in_error=expired&y=1+2#part");
      const res = await browser.callback({ error: "access_denied", state });
      expect(res.headers.get("Location")).toBe(
        `${APP_ORIGIN}/a?x=a%20b&y=1+2&sign_in_error=cancelled#part`,
      );
    });

    it("a forged Host changes neither the redirect address nor the return", async () => {
      const browser = h.browser();
      const host = "http://evil.example.test";
      const headers = { Host: "evil.example.test", "X-Forwarded-Host": "evil.example.test" };
      const start = await browser.request(`${host}/v1/auth/sign-in?return_to=/trips`, { headers });
      const location = new URL(start.headers.get("Location") ?? "");
      expect(location.href.startsWith(FakeSignIn.URL)).toBe(true);
      expect(location.href).not.toContain("evil");
      const query = new URLSearchParams({
        code: h.service.grant(await traveler),
        state: location.searchParams.get("state") ?? "",
      });
      const back = await browser.request(`${host}/v1/auth/callback?${query}`, { headers });
      expect(back.headers.get("Location")).toBe(`${APP_ORIGIN}/trips`);
    });
  });

  it("a failure redirect and a refused sign-out carry both headers too", async () => {
    expectPolicy(await h.browser().callback({ code: "x", state: "y" }));
    const refused = await h.browser().signOut({ Origin: "https://evil.example.test" });
    expect(refused.status).toBe(403);
    expectPolicy(refused);
    expectPolicy(await h.browser().signOut());
  });

  it.each(["/v1/auth/sign-in", "/v1/auth/callback"])(
    "HEAD %s does nothing and sets no cookie",
    async (path) => {
      const browser = h.browser();
      const { state } = await browser.start();
      const code = h.service.grant(await h.traveler());
      const calls = [h.service.starts, h.service.finishes];
      h.queries.length = 0;
      const res = await browser.request(`${path}?${new URLSearchParams({ code, state })}`, {
        method: "HEAD",
      });
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET");
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(res.headers.get("Location")).toBeNull();
      expectPolicy(res);
      expect([h.service.starts, h.service.finishes]).toEqual(calls);
      expect(h.queries).toEqual([]);
    },
  );
});

describe("a bad callback signs nobody in", () => {
  async function counts() {
    const [row] = await h.owner`
      SELECT (SELECT count(*)::int FROM app.app_user) AS users,
             (SELECT count(*)::int FROM app.user_identity) AS identities,
             (SELECT count(*)::int FROM app.auth_session) AS sessions`;
    return { ...row };
  }

  /**
   * Runs `fail` in a browser that is already signed in as somebody, and checks that nothing
   * changed: no row, no session cookie, no attempt left, and that session still works. `finishes`
   * is how often the sign-in service was asked to finish a sign-in.
   */
  async function changesNothing(
    finishes: number,
    fail: (browser: Browser, owner: Traveler) => Promise<Response>,
  ) {
    const traveler = await h.traveler();
    const browser = h.browser();
    const session = await h.signIn(browser, traveler);
    const before = await counts();
    const finished = h.service.finishes;
    const res = await fail(browser, traveler);
    expect(h.service.finishes - finished).toBe(finishes);
    expect(res.status).toBe(303);
    expectPolicy(res);
    expect(setCookies(res)).toEqual([deletion(ATTEMPT)]);
    expect(await counts()).toEqual(before);
    expect([...browser.cookies]).toEqual([[SESSION, session]]);
    expect(await browser.me()).toBe(traveler.id);
    return res;
  }

  it("no attempt cookie, and one that cannot be read, are expired without finishing", async () => {
    for (const planted of [undefined, "", "not-json", encodeAttempt({} as never)]) {
      const res = await changesNothing(0, async (browser, traveler) => {
        const { state } = await browser.start("/trips");
        browser.cookies.delete(ATTEMPT);
        if (planted !== undefined) browser.cookies.set(ATTEMPT, planted);
        return await browser.callback({ code: h.service.grant(traveler), state });
      });
      expectFailure(res, "expired");
    }
  });

  it("a wrong, missing, empty or doubled state is expired without finishing", async () => {
    const bad: ((state: string) => string)[] = [
      () => "&state=someone-elses",
      () => "",
      () => "&state=",
      (state) => `&state=${state}&state=${state}`,
      (state) => `&state=${state}&state=other`,
    ];
    for (const query of bad) {
      const res = await changesNothing(0, async (browser, traveler) => {
        const { state } = await browser.start("/trips");
        const code = h.service.grant(traveler);
        return await browser.request(`/v1/auth/callback?code=${code}${query(state)}`);
      });
      expectFailure(res, "expired", "/trips");
    }
  });

  it("repeating a finished callback is expired, and the session it made still works", async () => {
    const traveler = await h.traveler();
    const browser = h.browser();
    const { state } = await browser.start("/trips");
    const params = { code: h.service.grant(traveler), state };
    expect((await browser.callback(params)).headers.get("Location")).toBe(`${APP_ORIGIN}/trips`);
    const before = h.service.finishes;
    const res = await browser.callback(params);
    expectFailure(res, "expired");
    expect(setCookies(res)).toEqual([deletion(ATTEMPT)]);
    expect(h.service.finishes).toBe(before);
    expect(await h.sessions(traveler)).toHaveLength(1);
    expect(await browser.me()).toBe(traveler.id);
  });

  it("the older of two attempts is expired and ends the newer one; starting again works", async () => {
    const res = await changesNothing(0, async (browser, traveler) => {
      const older = await browser.start("/older");
      const newer = await browser.start("/newer");
      const first = await browser.callback({
        code: h.service.grant(traveler),
        state: older.state,
      });
      expectFailure(first, "expired", "/newer");
      return await browser.callback({ code: h.service.grant(traveler), state: newer.state });
    });
    expectFailure(res, "expired");
    const traveler = await h.traveler();
    const browser = h.browser();
    await h.signIn(browser, traveler);
    expect(await browser.me()).toBe(traveler.id);
  });

  it("two copies of one callback at the same moment make one session", async () => {
    const traveler = await h.traveler();
    const browser = h.browser();
    const { state } = await browser.start("/trips");
    const params = { code: h.service.grant(traveler), state };
    const answers = await Promise.all([browser.callback(params), browser.callback(params)]);
    const locations = answers.map((res) => res.headers.get("Location")).sort();
    expect(locations).toEqual([`${APP_ORIGIN}/trips`, `${APP_ORIGIN}/trips?sign_in_error=failed`]);
    expect(answers.flatMap((res) => named(res, SESSION))).toHaveLength(1);
    expect(await h.sessions(traveler)).toHaveLength(1);
    expect(await browser.me()).toBe(traveler.id);
  });

  it("a cancelled sign-in is cancelled", async () => {
    const res = await changesNothing(1, async (browser) => {
      const { state } = await browser.start("/trips");
      return await browser.callback({ error: "access_denied", state });
    });
    expectFailure(res, "cancelled", "/trips");
  });

  it("a missing code and a rejected exchange are failed", async () => {
    for (const params of [{}, { code: "never-granted" }] as Record<string, string>[]) {
      const res = await changesNothing(1, async (browser) => {
        const { state } = await browser.start("/trips");
        return await browser.callback({ ...params, state });
      });
      expectFailure(res, "failed", "/trips");
    }
  });

  it("the sign-in service out of reach is unavailable, at the start and at the callback", async () => {
    try {
      const atStart = await changesNothing(0, (browser) => {
        h.service.available = false;
        return browser.request("/v1/auth/sign-in?return_to=/trips");
      });
      expectFailure(atStart, "unavailable", "/trips");
      h.service.available = true;
      const atCallback = await changesNothing(1, async (browser, traveler) => {
        const { state } = await browser.start("/trips");
        h.service.available = false;
        return await browser.callback({ code: h.service.grant(traveler), state });
      });
      expectFailure(atCallback, "unavailable", "/trips");
    } finally {
      h.service.available = true;
    }
  });

  it("an unreachable database is unavailable", async () => {
    const down = authHarness({ databaseUrl: UNREACHABLE_URL });
    try {
      const browser = down.browser();
      browser.cookies.set(SESSION, "B".repeat(43));
      const { state } = await browser.start("/trips");
      const code = down.service.grant({ issuer: ISSUER, subject: "anybody" });
      const res = await browser.callback({ code, state });
      expectFailure(res, "unavailable", "/trips");
      expect(setCookies(res)).toEqual([deletion(ATTEMPT)]);
      expect(browser.cookies.get(SESSION)).toBe("B".repeat(43));
    } finally {
      await down.close();
    }
  });

  it("an unknown account and a deleted traveler are unknown_user, and create nothing", async () => {
    const deleted = await h.traveler({ deleted: true });
    const accounts = [
      { issuer: ISSUER, subject: "nobody-we-know" },
      { issuer: "https://other-issuer.test", subject: (await h.traveler()).subject },
      deleted,
    ];
    for (const account of accounts) {
      const res = await changesNothing(1, async (browser) => {
        const { state } = await browser.start("/trips");
        return await browser.callback({ code: h.service.grant(account), state });
      });
      expectFailure(res, "unknown_user", "/trips");
    }
    const bearer = await h.app.request("/v1/me", {
      headers: { Authorization: `Bearer ${deleted.token}` },
    });
    expect(bearer.status).toBe(403);
    expect(((await bearer.json()) as { code: string }).code).toBe("unknown_user");
  });
});
