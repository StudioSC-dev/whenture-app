import { afterAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import {
  createPlaceLookupRunner,
  type PlaceLookupRunner,
} from "../../src/features/places/runner.ts";
import { ownerSql } from "../helpers.ts";
import { clearLookups, HeldPlaces, quietLog } from "../places/spy.ts";
import { newId, newKey } from "../trips/harness.ts";
import {
  APP_ORIGIN,
  authHarness,
  type Browser,
  deletion,
  expectFailure,
  expectPolicy,
  SESSION,
  setCookies,
  sha256,
  type Traveler,
  UNREACHABLE_URL,
} from "./harness.ts";

/*
 * AC5, AC7 and AC8: our own session on the real cloud app and Postgres 18. Age is made by moving
 * the stored timestamps back, never by waiting.
 */

const h = authHarness();
afterAll(() => h.close());
beforeEach(() => {
  h.queries.length = 0;
});

async function signedIn(): Promise<{ traveler: Traveler; browser: Browser; value: string }> {
  const traveler = await h.traveler();
  const browser = h.browser();
  const value = await h.signIn(browser, traveler);
  h.queries.length = 0;
  return { traveler, browser, value };
}

const writes = () => h.queries.filter((q) => /^\s*(insert|update|delete|begin)/i.test(q));

/** How far `expires_at` is from now and from the sign-in, in hours. */
async function ends(value: string): Promise<{ fromNow: number; afterSignIn: number }> {
  const [row] = await h.owner<{ fromNow: number; afterSignIn: number }[]>`
    SELECT extract(epoch FROM expires_at - now())::float8 / 3600 AS "fromNow",
           extract(epoch FROM expires_at - created_at)::float8 / 3600 AS "afterSignIn"
    FROM app.auth_session WHERE token_hash = ${sha256(value)}`;
  if (!row) throw new Error("no session row");
  return row;
}

const DAY = 24;

describe("session renewal and limits", () => {
  it("within 24 hours of a renewal a request runs one query and no write", async () => {
    const { traveler, browser, value } = await signedIn();
    await h.age(value, { created: "3 days", renewed: "23 hours 59 minutes", ends: "10 days" });
    h.queries.length = 0;
    expect(await browser.me()).toBe(traveler.id);
    expect(h.queries).toHaveLength(1);
    expect(h.queries[0]).toMatch(/^select/i);
    expect((await ends(value)).fromNow).toBeCloseTo(10 * DAY, 1);
  });

  it("after 24 hours ten requests at once all succeed and one of them renews, with no cookie", async () => {
    const { traveler, browser, value } = await signedIn();
    await h.age(value, { created: "3 days", renewed: "24 hours 1 minute", ends: "5 days" });
    // Counts every updated row of this session, whoever updates it.
    await h.owner.unsafe(`
      CREATE SCHEMA renewal_count;
      CREATE TABLE renewal_count.updated (id uuid);
      CREATE FUNCTION renewal_count.note() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS
        $$ BEGIN INSERT INTO renewal_count.updated VALUES (NEW.id); RETURN NULL; END $$;
      CREATE TRIGGER renewal_count AFTER UPDATE ON app.auth_session
        FOR EACH ROW EXECUTE FUNCTION renewal_count.note();`);
    try {
      // The row is held until all ten have read it as due and wait to renew it, so they race.
      let requests: Promise<Response>[] = [];
      const holder = ownerSql(inject("db").ownerUrl);
      try {
        await holder.begin(async (tx) => {
          await tx`SELECT id FROM app.auth_session WHERE token_hash = ${sha256(value)} FOR UPDATE`;
          requests = Array.from({ length: 10 }, () => browser.request("/v1/me"));
          await vi.waitFor(
            async () => {
              const [row] = await h.owner<{ n: number }[]>`
                SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE wait_event_type = 'Lock' AND query ILIKE 'update "app"."auth_session"%'`;
              expect(row?.n).toBe(10);
            },
            { timeout: 10_000 },
          );
        });
      } finally {
        await holder.end();
      }
      const answers = await Promise.all(requests);
      for (const res of answers) {
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ userId: traveler.id });
        expect(res.headers.getSetCookie()).toEqual([]);
      }
      const [row] = await h.owner`SELECT count(*)::int AS n FROM renewal_count.updated`;
      expect(row?.n).toBe(1);
    } finally {
      await h.owner.unsafe("DROP SCHEMA renewal_count CASCADE");
    }
    expect((await ends(value)).fromNow).toBeCloseTo(30 * DAY, 1);
    // And the next request only reads again.
    h.queries.length = 0;
    expect(await browser.me()).toBe(traveler.id);
    expect(writes()).toEqual([]);
  });

  it("near day 180 the end never passes 180 days after sign-in", async () => {
    const { traveler, browser, value } = await signedIn();
    await h.age(value, { created: "175 days", renewed: "2 days", ends: "1 day" });
    expect(await browser.me()).toBe(traveler.id);
    const after = await ends(value);
    expect(after.afterSignIn).toBeCloseTo(180 * DAY, 3);
    expect(after.fromNow).toBeCloseTo(5 * DAY, 1);
    // Renewed again at the limit, it stays there.
    await h.age(value, { created: "179 days", renewed: "2 days", ends: "1 hour" });
    expect(await browser.me()).toBe(traveler.id);
    expect((await ends(value)).afterSignIn).toBeCloseTo(180 * DAY, 3);
  });

  it("a session last renewed 29 days ago works and is renewed, without the sign-in service", async () => {
    const { traveler, browser, value } = await signedIn();
    await h.age(value, { created: "29 days", ends: "1 day" });
    const calls = [h.service.starts, h.service.finishes];
    expect(await browser.me()).toBe(traveler.id);
    expect((await ends(value)).fromNow).toBeCloseTo(30 * DAY, 1);
    expect([h.service.starts, h.service.finishes]).toEqual(calls);
  });

  it("a session past its end is 401 and is not renewed, and the cookie is left alone", async () => {
    const { browser, value } = await signedIn();
    await h.age(value, { created: "31 days", renewed: "30 days", ends: "-1 second" });
    const before = await ends(value);
    h.queries.length = 0;
    const res = await browser.request("/v1/me");
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(writes()).toEqual([]);
    expect((await ends(value)).afterSignIn).toBe(before.afterSignIn);
  });

  it("a removed identity and a soft-deleted user are 401", async () => {
    const removed = await signedIn();
    await h.owner`DELETE FROM app.user_identity WHERE user_id = ${removed.traveler.id}`;
    expect(await removed.browser.me()).toBe(401);

    const deleted = await signedIn();
    await h.age(deleted.value, { created: "3 days", ends: "5 days" });
    await h.owner`UPDATE app.app_user SET deleted_at = now() WHERE id = ${deleted.traveler.id}`;
    expect(await h.sessions(deleted.traveler)).toHaveLength(1);
    h.queries.length = 0;
    expect(await deleted.browser.me()).toBe(401);
    expect(writes()).toEqual([]);
  });

  it("a malformed cookie is 401 and runs no query; a well-formed unknown one is 401", async () => {
    const { value } = await signedIn();
    for (const bad of ["", "x", value.slice(1), `${value}A`, `${value.slice(1)}.`, "%00"]) {
      const browser = h.browser();
      browser.cookies.set(SESSION, bad);
      expect(await browser.me(), bad).toBe(401);
    }
    expect(h.queries).toEqual([]);
    const unknown = h.browser();
    unknown.cookies.set(SESSION, "C".repeat(43));
    expect(await unknown.me()).toBe(401);
  });

  it("a callback and a cookie request wait for a 3 second lock on the identities, then succeed", async () => {
    const { traveler, browser } = await signedIn();
    const other = await h.traveler();
    const phone = h.browser();
    const { state } = await phone.start("/trips");
    const code = h.service.grant(other);

    const locker = ownerSql(inject("db").ownerUrl);
    let answered = 0;
    let requests: Promise<Response>[] = [];
    try {
      await locker.begin(async (tx) => {
        await tx`LOCK TABLE app.user_identity IN ACCESS EXCLUSIVE MODE`;
        const locked = performance.now();
        requests = [phone.callback({ code, state }), browser.request("/v1/me")];
        for (const request of requests) {
          void request.then(
            () => answered++,
            () => answered++,
          );
        }
        let waiting = 0;
        while (performance.now() - locked < 3_000) {
          const [row] = await tx<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_locks
            WHERE relation = 'app.user_identity'::regclass AND NOT granted`;
          waiting = Math.max(waiting, row?.n ?? 0);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(waiting).toBe(2);
        expect(answered).toBe(0);
      });
    } finally {
      await locker.end();
    }
    const [back, me] = await Promise.all(requests);
    expect(back?.headers.get("Location")).toBe(`${APP_ORIGIN}/trips`);
    expect(await phone.me()).toBe(other.id);
    expect(me?.status).toBe(200);
    expect(await me?.json()).toEqual({ userId: traveler.id });
  });

  it("with the database unreachable a cookie request is a 500 problem that keeps the cookie", async () => {
    const down = authHarness({ databaseUrl: UNREACHABLE_URL });
    try {
      const browser = down.browser();
      browser.cookies.set(SESSION, "D".repeat(43));
      for (const res of [await browser.request("/v1/me"), await browser.signOut()]) {
        expect(res.status).toBe(500);
        expect(res.headers.get("Content-Type")).toBe("application/problem+json");
        expect(((await res.json()) as { code: string }).code).toBe("internal");
        expect(res.headers.getSetCookie()).toEqual([]);
      }
    } finally {
      await down.close();
    }
  });
});

describe("cookie writes need our origin", () => {
  const trip = (headers: Record<string, string>): RequestInit => ({
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": newKey(), ...headers },
    body: JSON.stringify({ id: newId(), title: "Origin trip" }),
  });
  const code = async (res: Response) => ((await res.json()) as { code: string }).code;

  async function dropTrips(traveler: Traveler) {
    await h.owner`DELETE FROM app.trip WHERE id IN
                  (SELECT trip_id FROM app.trip_member WHERE user_id = ${traveler.id})`;
  }

  it("a write with the cookie and our Origin succeeds", async () => {
    const { traveler, browser } = await signedIn();
    const res = await browser.request("/v1/trips", trip({ Origin: APP_ORIGIN }));
    expect(res.status).toBe(201);
    await dropTrips(traveler);
  });

  it.each([
    ["no Origin", {}],
    ["null", { Origin: "null" }],
    ["another site", { Origin: "https://evil.example.test" }],
    ["a sibling subdomain", { Origin: "https://other.example.test" }],
    ["a subdomain of ours", { Origin: "https://x.app.example.test" }],
    ["another scheme", { Origin: "http://app.example.test" }],
    ["another port", { Origin: "https://app.example.test:8443" }],
    ["our Origin with a slash", { Origin: `${APP_ORIGIN}/` }],
    ["only a Referer", { Referer: `${APP_ORIGIN}/` }],
  ] as [string, Record<string, string>][])(
    "with %s it is 403 forbidden and no query runs",
    async (_name, headers) => {
      const { browser } = await signedIn();
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const res = await browser.request("/v1/trips", { ...trip(headers), method });
        expect(res.status, method).toBe(403);
        expect(await code(res)).toBe("forbidden");
      }
      expect(h.queries).toEqual([]);
      // Reading needs none.
      expect((await browser.request("/v1/trips", { headers })).status).toBe(200);
    },
  );

  it("a bearer write needs no Origin, with or without a cookie next to it", async () => {
    const { traveler, browser } = await signedIn();
    const bearer = { Authorization: `Bearer ${traveler.token}` };
    expect((await h.app.request("/v1/trips", trip(bearer))).status).toBe(201);
    expect((await browser.request("/v1/trips", trip(bearer))).status).toBe(201);
    await dropTrips(traveler);
  });

  it.each(["Bearer not-a-known-token", "Bearer ", "", "Basic eDp5"])(
    "with the bad credential %j and a good cookie the answer is 401",
    async (header) => {
      const { browser } = await signedIn();
      const headers = { Authorization: header, Origin: APP_ORIGIN };
      expect((await browser.request("/v1/me", { headers })).status).toBe(401);
      const write = await browser.request("/v1/trips", trip(headers));
      expect(write.status).toBe(401);
      expect(h.queries).toEqual([]);
    },
  );
});

describe("an answer to a cookie is never stored for another traveler", () => {
  it("sets private, no-store where a route says nothing, and leaves a route's own header", async () => {
    const { traveler, browser } = await signedIn();
    const write = (path: string, body: object) =>
      browser.request(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": newKey(),
          Origin: APP_ORIGIN,
        },
        body: JSON.stringify(body),
      });
    const policy = (res: Response) => [res.status, res.headers.get("Cache-Control")];
    const search = newId();
    const tripId = newId();
    const queued = await write("/v1/place-searches", { id: search, query: "ramen" });
    expect(policy(queued)).toEqual([202, "private, no-store"]);
    expect(policy(await write("/v1/trips", { id: tripId, title: "Cached trip" }))).toEqual([
      201,
      "private, no-store",
    ]);

    const result = `/v1/place-searches/${search}`;
    expect(policy(await browser.request(result))).toEqual([200, "private, no-store"]);
    // Another traveler's answer to the same URL, an error, is not stored either.
    const other = (await signedIn()).browser;
    expect(policy(await other.request(result))).toEqual([404, "private, no-store"]);
    // The routes that choose their own keep it.
    expect(policy(await browser.request(`/v1/trips/${tripId}`))).toEqual([
      200,
      "private, no-cache",
    ]);
    // A bearer's answer is as it was.
    const headers = { Authorization: `Bearer ${traveler.token}` };
    expect(policy(await h.app.request(result, { headers }))).toEqual([200, null]);

    await h.owner`DELETE FROM app.place_lookup WHERE id = ${search}`;
    await h.owner`DELETE FROM app.trip WHERE id = ${tripId}`;
  });

  it("a place search and its poll work with the cookie, and the poll starts the run it waits for", async () => {
    await clearLookups(h.owner);
    const asked: string[] = [];
    let asking = "search";
    let runner: PlaceLookupRunner | undefined;
    const own = authHarness({
      lookups: (db) => {
        const places = new HeldPlaces();
        places.release();
        const made = createPlaceLookupRunner({ db, places, log: quietLog });
        runner = made;
        return {
          // The search's own start is lost, as when its process stops, so only the poll's can run it.
          start: () => {
            asked.push(asking);
            if (asking === "poll") made.start();
          },
          attempted: (searchId, signal) => made.attempted(searchId, signal),
        };
      },
    });
    try {
      const browser = own.browser();
      await own.signIn(browser, await own.traveler());
      const id = newId();
      const queued = await browser.request("/v1/place-searches", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": newKey(),
          Origin: APP_ORIGIN,
        },
        body: JSON.stringify({ id, query: "ramen" }),
      });
      expect(queued.status).toBe(202);
      expect(queued.headers.get("Cache-Control")).toBe("private, no-store");

      asking = "poll";
      const answer = await browser.request(`/v1/place-searches/${id}`);
      expect(answer.status).toBe(200);
      expect(answer.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await answer.json()).toMatchObject({
        id,
        status: "done",
        candidates: [{ nameEn: "ramen" }],
      });
      expect(asked).toEqual(["search", "poll"]);
    } finally {
      await runner?.stop();
      await clearLookups(h.owner);
      await own.close();
    }
  });
});

describe("sign-out ends the session", () => {
  it("deletes the row and the cookie, and a copied cookie is 401; other devices stay", async () => {
    const { traveler, browser, value } = await signedIn();
    const tablet = h.browser();
    const other = await h.signIn(tablet, traveler);
    const copy = h.browser();
    copy.cookies.set(SESSION, value);

    const res = await browser.signOut();
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expectPolicy(res);
    expect(setCookies(res)).toEqual([deletion(SESSION)]);
    expect((await h.sessions(traveler)).map((r) => r.token_hash)).toEqual([sha256(other)]);
    expect(await copy.me()).toBe(401);
    expect(await tablet.me()).toBe(traveler.id);
  });

  it("a second sign-out and one with no cookie are 204 too", async () => {
    const { browser, value } = await signedIn();
    expect((await browser.signOut()).status).toBe(204);
    expect((await browser.signOut()).status).toBe(204);
    browser.cookies.set(SESSION, value);
    expect((await browser.signOut()).status).toBe(204);
    const stranger = await h.browser().signOut();
    expect(stranger.status).toBe(204);
    expect(setCookies(stranger)).toEqual([deletion(SESSION)]);
  });

  it("a wrong Origin is 403 and deletes nothing, with or without a bearer or a cookie", async () => {
    const { traveler, browser } = await signedIn();
    const bearer = { Authorization: `Bearer ${traveler.token}` };
    for (const origin of [{}, { Origin: "https://evil.example.test" }, { Origin: "null" }]) {
      for (const headers of [origin, { ...origin, ...bearer }]) {
        for (const from of [browser, h.browser()]) {
          const res = await from.signOut(headers as Record<string, string>);
          expect(res.status).toBe(403);
          expect(((await res.json()) as { code: string }).code).toBe("forbidden");
          expect(res.headers.getSetCookie()).toEqual([]);
        }
      }
    }
    expect(h.queries).toEqual([]);
    expect(await browser.me()).toBe(traveler.id);
  });

  it("ignores the Authorization header, good or bad", async () => {
    const { traveler, browser } = await signedIn();
    const other = await h.traveler();
    const otherPhone = h.browser();
    await h.signIn(otherPhone, other);
    const headers = { Origin: APP_ORIGIN, Authorization: `Bearer ${other.token}` };
    expect((await browser.signOut(headers)).status).toBe(204);
    expect(await h.sessions(traveler)).toEqual([]);
    expect(await otherPhone.me()).toBe(other.id);
    const bad = { Origin: APP_ORIGIN, Authorization: "Bearer not-a-known-token" };
    expect((await otherPhone.signOut(bad)).status).toBe(204);
    expect(await h.sessions(other)).toEqual([]);
  });

  it("a sign-in after a sign-out works again", async () => {
    const { traveler, browser } = await signedIn();
    await browser.signOut();
    const { state } = await browser.start();
    expectFailure(await browser.callback({ error: "access_denied", state }), "cancelled");
    await h.signIn(browser, traveler);
    expect(await browser.me()).toBe(traveler.id);
  });
});
