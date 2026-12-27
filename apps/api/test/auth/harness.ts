import { createHash } from "node:crypto";
import { createDb, type Db } from "@whenture/db";
import type { SignIn, VerifiedIdentity } from "@whenture/ports";
import { FakeIdentity, FakeSignIn } from "@whenture/ports/fakes";
import type postgres from "postgres";
import { expect, inject } from "vitest";
import type { ApiApp } from "../../src/app.ts";
import type { PlaceLookups } from "../../src/types.ts";
import { APP_ORIGIN, buildApp, insertUser, ownerSql } from "../helpers.ts";
import { newId } from "../trips/harness.ts";

/*
 * Shared setup for the browser sign-in scenarios: the real cloud app on the shared test database
 * as the API login, the fake sign-in service, and a `Browser` that keeps cookies as one does.
 */

export { APP_ORIGIN };

export const ISSUER = "https://issuer.sign-in.test";
export const SESSION = "__Host-session";
export const ATTEMPT = "__Host-sign-in";

/** A database that refuses every connection. */
export const UNREACHABLE_URL = "postgres://api_test:pw@127.0.0.1:1/none";

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export interface SetCookie {
  name: string;
  value: string;
  /** The attributes as sent, sorted. */
  attributes: string[];
}

/** Every `Set-Cookie` header of a response, each read on its own. */
export function setCookies(res: Response): SetCookie[] {
  return res.headers.getSetCookie().map((header) => {
    const [pair = "", ...attributes] = header.split("; ");
    const at = pair.indexOf("=");
    return { name: pair.slice(0, at), value: pair.slice(at + 1), attributes: attributes.sort() };
  });
}

/** What clearing a cookie must look like: the same attributes, no `Domain`, and no time left. */
export const deletion = (name: string): SetCookie => ({
  name,
  value: "",
  attributes: ["HttpOnly", "Max-Age=0", "Path=/", "SameSite=Lax", "Secure"],
});

export interface Attempt {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
}

export const encodeAttempt = (attempt: Attempt) =>
  Buffer.from(JSON.stringify(attempt)).toString("base64url");
export const decodeAttempt = (value: string) =>
  JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Attempt;

/** One browser profile: sends its cookies, applies every `Set-Cookie`, follows no redirect. */
export class Browser {
  readonly cookies = new Map<string, string>();
  readonly #app: ApiApp;
  readonly #seen: (res: Response) => void;

  constructor(app: ApiApp, seen: (res: Response) => void = () => {}) {
    this.#app = app;
    this.#seen = seen;
  }

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) {
      headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const res = await this.#app.request(path, { ...init, headers });
    this.#seen(res.clone());
    for (const { name, value, attributes } of setCookies(res)) {
      if (attributes.includes("Max-Age=0")) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  /** `GET /v1/auth/sign-in`; the attempt it left in the cookie. */
  async start(returnTo?: string): Promise<Attempt> {
    const query = returnTo === undefined ? "" : `?return_to=${encodeURIComponent(returnTo)}`;
    const res = await this.request(`/v1/auth/sign-in${query}`);
    expect(res.status).toBe(303);
    return decodeAttempt(this.cookies.get(ATTEMPT) ?? "");
  }

  callback(params: Record<string, string>): Promise<Response> {
    return this.request(`/v1/auth/callback?${new URLSearchParams(params)}`);
  }

  /** The user `/v1/me` names for this browser's cookies, or the status when it names none. */
  async me(): Promise<string | number> {
    const res = await this.request("/v1/me");
    return res.status === 200 ? ((await res.json()) as { userId: string }).userId : res.status;
  }

  signOut(headers: Record<string, string> = { Origin: APP_ORIGIN }): Promise<Response> {
    return this.request("/v1/auth/sign-out", { method: "POST", headers });
  }
}

export interface Traveler {
  id: string;
  issuer: string;
  subject: string;
  /** A bearer token the fake `Identity` accepts. */
  token: string;
}

export interface AuthHarness {
  owner: postgres.Sql;
  app: ApiApp;
  service: FakeSignIn;
  queries: string[];
  logs: ReturnType<typeof buildApp>["logs"];
  traveler(options?: { deleted?: boolean }): Promise<Traveler>;
  browser(): Browser;
  /** Signs `traveler` in through the two routes; the session value. */
  signIn(browser: Browser, traveler: Traveler, returnTo?: string): Promise<string>;
  /** This traveler's session rows, oldest first. */
  sessions(traveler: Traveler): Promise<SessionRow[]>;
  /** Moves a session's stored times back, as if that long had passed. */
  age(value: string, back: { created?: string; renewed?: string; ends?: string }): Promise<void>;
  close(): Promise<void>;
}

export interface SessionRow {
  token_hash: string;
  created_at: string;
  last_renewed_at: string;
  expires_at: string;
  row: string;
}

/** Builds the harness; call `close` in `afterAll`. */
export function authHarness(
  options: {
    service?: SignIn;
    databaseUrl?: string;
    seen?: (res: Response) => void;
    /** Builds what requests see of a place lookup runner, on the app's pool. Default none. */
    lookups?: (db: Db) => PlaceLookups;
  } = {},
): AuthHarness {
  const { ownerUrl, apiUrl } = inject("db");
  const owner = ownerSql(ownerUrl);
  const queries: string[] = [];
  const db: Db = createDb(options.databaseUrl ?? apiUrl, {
    role: "api",
    max: 12,
    onQuery: (text) => queries.push(text),
  });
  const tokens: [string, VerifiedIdentity][] = [];
  // A fresh fake per call, because its tokens are fixed when it is built.
  const identity = { verify: (token: string) => new FakeIdentity(tokens).verify(token) };
  const service = new FakeSignIn();
  const { app, logs } = buildApp({
    db,
    identity,
    profile: "cloud",
    signIn: { service: options.service ?? service, appOrigin: APP_ORIGIN },
    ...(options.lookups === undefined ? {} : { lookups: options.lookups(db) }),
  });
  const users: string[] = [];

  const h: AuthHarness = {
    owner,
    app,
    service,
    queries,
    logs,
    async traveler(made = {}) {
      const subject = `sub-${newId()}`;
      const id = await insertUser(owner, { issuer: ISSUER, subject, ...made });
      users.push(id);
      const token = `tok-${newId()}`;
      tokens.push([token, { issuer: ISSUER, subject, email: null }]);
      return { id, issuer: ISSUER, subject, token };
    },
    browser: () => new Browser(app, options.seen),
    async signIn(browser, traveler, returnTo) {
      const { state } = await browser.start(returnTo);
      const res = await browser.callback({ code: service.grant(traveler), state });
      expect(res.status).toBe(303);
      const value = setCookies(res).find((cookie) => cookie.name === SESSION)?.value;
      if (!value) throw new Error(`no session: ${res.headers.get("Location")}`);
      return value;
    },
    sessions: async (traveler) => [
      ...(await owner<SessionRow[]>`
        SELECT s.token_hash, s.created_at::text, s.last_renewed_at::text, s.expires_at::text,
               s::text AS row
        FROM app.auth_session s JOIN app.user_identity i ON i.id = s.identity_id
        WHERE i.user_id = ${traveler.id} ORDER BY s.created_at, s.id`),
    ],
    async age(value, { created = "0", renewed = created, ends }) {
      const rows = await owner`
        UPDATE app.auth_session
        SET created_at = now() - ${created}::text::interval,
            last_renewed_at = now() - ${renewed}::text::interval,
            expires_at = ${ends === undefined ? owner`expires_at` : owner`now() + ${ends}::text::interval`}
        WHERE token_hash = ${sha256(value)} RETURNING id`;
      expect(rows).toHaveLength(1);
    },
    async close() {
      if (users.length > 0) await owner`DELETE FROM app.app_user WHERE id IN ${owner(users)}`;
      await owner.end();
      await db.$client.end({ timeout: 5 });
    },
  };
  return h;
}

/** The `sign_in_error` redirect for `failure` on `path` (which has no query of its own). */
export function expectFailure(res: Response, failure: string, path = "/"): void {
  expect(res.status).toBe(303);
  expect(res.headers.get("Location")).toBe(`${APP_ORIGIN}${path}?sign_in_error=${failure}`);
}

/** The two headers of scope 3, on every answer of the sign-in routes. */
export function expectPolicy(res: Response): void {
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
}
