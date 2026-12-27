import { createHash } from "node:crypto";
import type { SignIn, SignInAttempt } from "@whenture/ports";
import { FakeSignIn } from "@whenture/ports/fakes";
import { expect, it } from "vitest";
import {
  APP_ORIGIN,
  ATTEMPT,
  type AuthHarness,
  authHarness,
  type Browser,
  decodeAttempt,
  expectFailure,
  ISSUER,
  SESSION,
  setCookies,
  sha256,
  UNREACHABLE_URL,
} from "./harness.ts";

/*
 * AC9: every secret of a sign-in is collected while the real routes run, then looked for in the
 * whole serialized log and in every raw response. `LeakySignIn` is a service that breaks the
 * port's promise and throws errors holding all it knows, so the routes are tested on their own.
 */

const CLIENT_SECRET = "client-secret-5e0c-hygiene";
const ID_TOKEN = "eyJhbGciOiJ0ZXN0In0.id-token-71ab.c2ln";
const EMAIL = "traveler-9c2e@example.test";

class LeakySignIn implements SignIn {
  readonly inner = new FakeSignIn();
  leaks = false;

  async start() {
    if (this.leaks) throw this.#error("start", {});
    return await this.inner.start();
  }

  async finish(callback: URLSearchParams, attempt: SignInAttempt) {
    if (this.leaks) throw this.#error(callback.toString(), attempt);
    return await this.inner.finish(callback, attempt);
  }

  #error(callback: string, attempt: object): Error {
    const known = JSON.stringify({ callback, attempt, CLIENT_SECRET, ID_TOKEN, EMAIL });
    return new Error(known, { cause: new Error(known) });
  }
}

const sessionHash = (value: string) => createHash("sha256").update(value).digest("base64url");

it("nothing secret in logs or out of place in a response", async () => {
  const secrets = new Map<string, string>([
    ["client secret", CLIENT_SECRET],
    ["ID token", ID_TOKEN],
    ["email", EMAIL],
  ]);
  const responses: Response[] = [];
  const service = new LeakySignIn();
  const options = { service, seen: (res: Response) => void responses.push(res) };
  const h = authHarness(options);
  const down = authHarness({ ...options, databaseUrl: UNREACHABLE_URL });
  let copies = 0;

  /** Remembers everything secret this browser holds or sends. */
  function note(values: Record<string, string>) {
    copies++;
    for (const [name, value] of Object.entries(values)) secrets.set(`${name} ${copies}`, value);
  }
  async function start(browser: Browser) {
    const attempt = await browser.start("/trips");
    const { state, nonce, verifier } = attempt;
    note({ state, nonce, verifier, attemptCookie: browser.cookies.get(ATTEMPT) ?? "" });
    return attempt;
  }
  async function signIn(from: AuthHarness, browser: Browser, who: object) {
    const { state } = await start(browser);
    const code = service.inner.grant(who as { issuer: string; subject: string });
    note({ code });
    const res = await browser.callback({ code, state });
    const session = setCookies(res).find((cookie) => cookie.name === SESSION)?.value;
    if (session !== undefined) {
      note({ session, hash: sha256(session), otherHash: sessionHash(session) });
    }
    expect(from.logs.lines().length).toBeGreaterThan(0);
    return res;
  }

  try {
    const traveler = await h.traveler();
    note({ subject: traveler.subject, bearer: traveler.token });
    const browser = h.browser();

    // A sign-in, a second one, a renewal, a write from elsewhere.
    expect((await signIn(h, browser, traveler)).headers.get("Location")).toBe(
      `${APP_ORIGIN}/trips`,
    );
    await signIn(h, browser, traveler);
    const session = browser.cookies.get(SESSION) ?? "";
    await h.age(session, { created: "3 days", ends: "5 days" });
    expect(await browser.me()).toBe(traveler.id);
    expect((await browser.request("/v1/trips", { method: "POST" })).status).toBe(403);
    const bearer = { Authorization: `Bearer ${traveler.token}` };
    expect((await h.browser().request("/v1/me", { headers: bearer })).status).toBe(200);

    // Every failure of AC4.
    const { state } = await start(browser);
    expectFailure(
      await browser.callback({ code: "code-with-no-attempt", state: "x" }),
      "expired",
      "/trips",
    );
    note({ lostCode: "code-with-no-attempt" });
    expectFailure(await browser.callback({ code: "code-again", state }), "expired");
    note({ repeatedCode: "code-again" });
    const cancelled = await start(browser);
    const denied = { error: "access_denied", state: cancelled.state };
    expectFailure(await browser.callback(denied), "cancelled", "/trips");
    expectFailure(
      await browser.callback({ state: (await start(browser)).state }),
      "failed",
      "/trips",
    );
    note({ refusedCode: "code-never-granted" });
    const refused = { code: "code-never-granted", state: (await start(browser)).state };
    expectFailure(await browser.callback(refused), "failed", "/trips");
    note({ strangersSubject: "subject-of-nobody-41f0" });
    const stranger = { issuer: ISSUER, subject: "subject-of-nobody-41f0" };
    expectFailure(await signIn(h, browser, stranger), "unknown_user", "/trips");
    const deleted = await h.traveler({ deleted: true });
    note({ deletedSubject: deleted.subject });
    expectFailure(await signIn(h, browser, deleted), "unknown_user", "/trips");
    service.inner.available = false;
    expectFailure(await browser.request("/v1/auth/sign-in"), "unavailable");
    service.inner.available = true;
    const unlucky = await start(browser);
    note({ leakedCode: "code-in-a-thrown-error" });
    service.leaks = true;
    const thrown = await browser.callback({ code: "code-in-a-thrown-error", state: unlucky.state });
    expectFailure(thrown, "unavailable", "/trips");
    expectFailure(await browser.request("/v1/auth/sign-in"), "unavailable");
    service.leaks = false;

    // The database down during a callback, a cookie lookup, a bearer lookup and a sign-out.
    const offline = down.browser();
    expectFailure(await signIn(down, offline, traveler), "unavailable", "/trips");
    offline.cookies.set(SESSION, session);
    expect((await offline.request("/v1/me")).status).toBe(500);
    const offlineTraveler = await down.traveler();
    note({ offlineSubject: offlineTraveler.subject, offlineBearer: offlineTraveler.token });
    const offlineBearer = { Authorization: `Bearer ${offlineTraveler.token}` };
    expect((await down.browser().request("/v1/me", { headers: offlineBearer })).status).toBe(500);
    expect((await offline.signOut()).status).toBe(500);

    expect((await browser.signOut()).status).toBe(204);
    expect(await browser.me()).toBe(401);

    expect(new Set(secrets.values()).size).toBe(secrets.size);

    // The log: none of it, anywhere. One line per request, with the route's pattern.
    const log = h.logs.text() + down.logs.text();
    for (const [name, value] of secrets) {
      expect(value.length, name).toBeGreaterThan(7);
      expect(log, name).not.toContain(value);
      expect(log, name).not.toContain(encodeURIComponent(value));
    }
    const all = [...h.logs.lines(), ...down.logs.lines()];
    const lines = all.filter((line) => line.msg === "request");
    expect(lines).toHaveLength(responses.length);
    const routes = new Set(lines.map((line) => line.route));
    expect([...routes].sort()).toEqual([
      "/v1/auth/callback",
      "/v1/auth/sign-in",
      "/v1/auth/sign-out",
      "/v1/me",
      "/v1/trips",
    ]);
    // The failed lookups are logged, with a code to act on.
    const errors = lines.filter((line) => line.status === 500);
    expect(errors).toHaveLength(3);
    for (const line of errors) {
      expect(JSON.stringify(line.err)).toContain('"code":"ECONNREFUSED"');
    }

    // And one line per sign-in that ended without a session: what happened and why, no more.
    const ended = all.filter((line) => line.msg !== "request");
    expect(ended.map(({ level, time, pid, hostname, ...rest }) => rest)).toEqual(
      [
        { outcome: "expired" },
        { outcome: "expired" },
        { outcome: "cancelled" },
        { outcome: "failed", reason: "code" },
        { outcome: "failed", reason: "code" },
        { outcome: "unknown_user" },
        { outcome: "unknown_user" },
        { outcome: "unavailable", reason: "fake" },
        { outcome: "unavailable", reason: "exception" },
        { outcome: "unavailable", reason: "exception" },
        { outcome: "unavailable", reason: "database" },
      ].map((line) => ({ msg: "sign-in ended without a session", ...line })),
    );

    // The responses: each secret only in its own place.
    for (const res of responses) {
      const rest: string[] = [await res.text()];
      for (const [name, value] of res.headers) {
        if (name !== "set-cookie" && name !== "location") rest.push(`${name}: ${value}`);
      }
      let attempt: ReturnType<typeof decodeAttempt> | undefined;
      for (const cookie of setCookies(res)) {
        rest.push(cookie.attributes.join(";"));
        if (cookie.value === "") continue;
        if (cookie.name === SESSION) {
          expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
        } else {
          expect(cookie.name).toBe(ATTEMPT);
          attempt = decodeAttempt(cookie.value);
          expect(Object.keys(attempt).sort()).toEqual(["nonce", "returnTo", "state", "verifier"]);
        }
      }
      const location = res.headers.get("Location") ?? "";
      if (location.startsWith(FakeSignIn.URL)) {
        const url = new URL(location);
        expect(url.searchParams.get("state")).toBe(attempt?.state);
        expect(url.searchParams.get("nonce")).toBe(attempt?.nonce);
        for (const name of ["state", "nonce"]) url.searchParams.delete(name);
        rest.push(url.href);
      } else rest.push(location);
      for (const [name, value] of secrets) expect(rest.join("\n"), name).not.toContain(value);
    }
  } finally {
    await h.close();
    await down.close();
  }
});
