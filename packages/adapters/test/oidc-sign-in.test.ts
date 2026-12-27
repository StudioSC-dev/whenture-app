import { createHash } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { SignInAttempt, SignInResult } from "@whenture/ports";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OidcSignIn, OidcSignInConfigError } from "../src/oidc-sign-in/index.ts";

/*
 * AC2: the server-side code exchange against a local HTTP issuer. Each scenario changes one thing
 * about the issuer (`service`) or about the ID token's claims; everything else is a good sign-in,
 * so a rejection comes from that one thing.
 */

const CLIENT_ID = "whenture web:1";
/** Characters that form encoding changes, so a secret sent as it is would not match. */
const CLIENT_SECRET = "s3cret/+: %&=é~";
const CALLBACK_URL = "https://app.example.test/v1/auth/callback";
const SUBJECT = "traveler-subject-1";
const EMAIL = "traveler@example.test";
const KID = "sign-in-test-key";
const CODE = "one-time-code-7a1b";
const STATE_OF_CALLERS = "state-checked-by-the-caller";

type Step = "discovery" | "token" | "keys";
type Fault = "redirect" | "stall before the body" | "stall during the body" | "5xx";

interface TokenRequest {
  headers: IncomingHttpHeaders;
  form: URLSearchParams;
}

interface Service {
  /** Merged into the discovery document; undefined removes the member. */
  discovery: Record<string, unknown>;
  /** Merged into the ID token's claims; undefined removes the claim. */
  claims: Record<string, unknown>;
  signWith: "published key" | "another key";
  kid: string;
  tokenAnswer: { status: number; body: unknown } | null;
  fault: { step: Step; kind: Fault } | null;
}

let server: Server;
let issuer = "";
let published: CryptoKey;
let another: CryptoKey;
let jwk: Record<string, unknown>;
let service: Service;
let nonce = "";
let idToken = "";
let tokenRequests: TokenRequest[] = [];
const hits = new Map<string, number>();
const stalled = new Set<ServerResponse>();

const now = () => Math.floor(Date.now() / 1000);

async function signedToken(): Promise<string> {
  const claims: Record<string, unknown> = {
    iss: issuer,
    aud: CLIENT_ID,
    sub: SUBJECT,
    email: EMAIL,
    nonce,
    iat: now(),
    exp: now() + 600,
    ...service.claims,
  };
  for (const [name, value] of Object.entries(claims)) if (value === undefined) delete claims[name];
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: "ES256", kid: service.kid })
    .sign(service.signWith === "published key" ? published : another);
}

const STEPS: Record<string, Step> = {
  "/.well-known/openid-configuration": "discovery",
  "/token": "token",
  "/jwks.json": "keys",
};

/** The good answer of each step. */
async function answer(step: Step): Promise<{ status: number; body: unknown }> {
  if (step === "keys") return { status: 200, body: { keys: [jwk] } };
  if (step === "token") {
    if (service.tokenAnswer !== null) return service.tokenAnswer;
    idToken = await signedToken();
    return {
      status: 200,
      body: { access_token: "access-token-9d", token_type: "Bearer", id_token: idToken },
    };
  }
  return {
    status: 200,
    body: {
      issuer,
      authorization_endpoint: `${issuer}/authorize?tenant=one`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks.json`,
      ...service.discovery,
    },
  };
}

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  published = pair.privateKey;
  another = (await generateKeyPair("ES256")).privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: "ES256", use: "sig" };
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    hits.set(url.pathname, (hits.get(url.pathname) ?? 0) + 1);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const moved = url.pathname.startsWith("/moved");
    const step = STEPS[moved ? url.pathname.slice("/moved".length) : url.pathname];
    if (step === undefined) return void res.writeHead(404).end();
    if (step === "token") {
      tokenRequests.push({
        headers: req.headers,
        form: new URLSearchParams(Buffer.concat(chunks).toString("utf8")),
      });
    }
    const { status, body } = await answer(step);
    const text = JSON.stringify(body);
    const fault = service.fault?.step === step && !moved ? service.fault.kind : null;
    if (fault === "redirect") {
      // The target would answer well, so following it would sign the traveler in.
      return void res.writeHead(307, { Location: `${issuer}/moved${url.pathname}` }).end();
    }
    if (fault === "5xx") return void res.writeHead(503).end(text);
    if (fault === "stall before the body") return void stalled.add(res);
    res.writeHead(status, { "Content-Type": "application/json" });
    if (fault === "stall during the body") {
      stalled.add(res);
      return void res.write(text.slice(0, 5));
    }
    res.end(text);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const res of stalled) res.destroy();
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
});

beforeEach(() => {
  service = {
    discovery: {},
    claims: {},
    signWith: "published key",
    kid: KID,
    tokenAnswer: null,
    fault: null,
  };
  tokenRequests = [];
  hits.clear();
});

const signIn = (config: Partial<ConstructorParameters<typeof OidcSignIn>[0]> = {}) =>
  new OidcSignIn({
    issuer,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    callbackUrl: CALLBACK_URL,
    ...config,
  });

async function started(port = signIn()): Promise<{ url: URL; attempt: SignInAttempt }> {
  const start = await port.start();
  if (start.kind !== "started") throw new Error(`not started: ${start.reason}`);
  nonce = start.attempt.nonce;
  return { url: new URL(start.url), attempt: start.attempt };
}

/** A whole sign-in whose callback carries `callback` (a good code by default). */
async function finished(
  callback: Record<string, string> | [string, string][] = { code: CODE },
): Promise<{ result: SignInResult; attempt: SignInAttempt }> {
  const port = signIn();
  const { attempt } = await started(port);
  const params = new URLSearchParams(callback);
  params.set("state", STATE_OF_CALLERS);
  const result = await port.finish(params, attempt);
  expectNothingSecret(result, attempt);
  return { result, attempt };
}

/** A result holds our own fixed words, or the issuer and subject: never a value of the sign-in. */
function expectNothingSecret(result: SignInResult, attempt: SignInAttempt): void {
  const text = JSON.stringify(result);
  for (const secret of [CODE, CLIENT_SECRET, attempt.verifier, attempt.nonce, "access-token-9d"]) {
    expect(text).not.toContain(secret);
  }
  if (idToken !== "") expect(text).not.toContain(idToken);
  expect(text).not.toContain(EMAIL);
  if (result.kind === "rejected" || result.kind === "unavailable") {
    expect(Object.keys(result).sort()).toEqual(["kind", "reason"]);
    expect(result.reason).toMatch(/^[a-z ]+$/);
  }
}

describe("server code exchange: the requests", () => {
  it("the authorization URL holds exactly the client, callback, scopes, PKCE, state, nonce and account choice", async () => {
    const { url, attempt } = await started();
    expect(`${url.origin}${url.pathname}`).toBe(`${issuer}/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      tenant: "one", // the endpoint's own query survives
      client_id: CLIENT_ID,
      redirect_uri: CALLBACK_URL,
      response_type: "code",
      scope: "openid email profile",
      code_challenge: createHash("sha256").update(attempt.verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: attempt.state,
      nonce: attempt.nonce,
      prompt: "select_account",
    });
    expect(url.href).not.toContain(attempt.verifier);
  });

  it("two starts share no state, nonce or verifier, and the values in one are independent", async () => {
    const one = await started();
    const two = await started();
    const values = [...Object.values(one.attempt), ...Object.values(two.attempt)];
    expect(values).toHaveLength(6);
    expect(new Set(values).size).toBe(6);
    // 32 random bytes each.
    for (const value of values) expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("the token request holds exactly the code, the callback URL and the verifier, with the secret by Basic", async () => {
    const { result, attempt } = await finished();
    expect(result).toEqual({ kind: "identity", issuer, subject: SUBJECT });
    expect(tokenRequests).toHaveLength(1);
    const [sent] = tokenRequests;
    expect(sent?.headers["content-type"]).toMatch(/^application\/x-www-form-urlencoded/);
    expect([...(sent?.form ?? [])].sort()).toEqual([
      ["code", CODE],
      ["code_verifier", attempt.verifier],
      ["grant_type", "authorization_code"],
      ["redirect_uri", CALLBACK_URL],
    ]);
  });

  /** The client id and secret as the service would decode them from Basic. */
  const basicPair = (sent: TokenRequest | undefined) => {
    const encoded = /^Basic (.+)$/.exec(sent?.headers.authorization ?? "")?.[1] ?? "";
    const pair = Buffer.from(encoded, "base64").toString("utf8");
    const decode = (part: string) => new URLSearchParams(`v=${part}`).get("v");
    return { raw: pair, parts: pair.split(":").map(decode) };
  };

  it.each([
    ["no list", undefined],
    ["Basic listed", ["client_secret_basic"]],
    ["both listed", ["client_secret_post", "client_secret_basic"]],
  ])("with %s the secret goes by Basic, each part form-encoded", async (_name, methods) => {
    service.discovery = { token_endpoint_auth_methods_supported: methods };
    expect((await finished()).result.kind).toBe("identity");
    const { raw, parts } = basicPair(tokenRequests[0]);
    expect(parts).toEqual([CLIENT_ID, CLIENT_SECRET]);
    expect(raw).toBe("whenture+web%3A1:s3cret%2F%2B%3A+%25%26%3D%C3%A9%7E");
    expect(tokenRequests[0]?.form.has("client_secret")).toBe(false);
  });

  it.each([
    ["only POST listed", ["client_secret_post"]],
    ["POST listed next to a method we don't support", ["private_key_jwt", "client_secret_post"]],
  ])("with %s the secret goes in the form", async (_name, methods) => {
    service.discovery = { token_endpoint_auth_methods_supported: methods };
    expect((await finished()).result.kind).toBe("identity");
    const [sent] = tokenRequests;
    expect(sent?.form.get("client_id")).toBe(CLIENT_ID);
    expect(sent?.form.get("client_secret")).toBe(CLIENT_SECRET);
    expect(sent?.headers.authorization).toBeUndefined();
  });

  it.each([
    ["no method we support", ["private_key_jwt", "none"]],
    ["an empty list", []],
  ])("with %s sign-in fails and the secret and code are not sent", async (_name, methods) => {
    service.discovery = { token_endpoint_auth_methods_supported: methods };
    expect((await finished()).result).toMatchObject({ reason: "client authentication" });
    expect(tokenRequests).toHaveLength(0);
  });
});

describe("server code exchange: the callback and the ID token", () => {
  it.each([
    ["as text", CLIENT_ID],
    ["as a list of one", [CLIENT_ID]],
  ])("a good code returns only issuer and subject, with the audience %s", async (_name, aud) => {
    service.claims = { aud };
    expect((await finished()).result).toEqual({ kind: "identity", issuer, subject: SUBJECT });
  });

  it.each([
    ["our client id", CLIENT_ID],
    ["nothing", undefined],
  ])("an ID token whose authorized party is %s is accepted", async (_name, azp) => {
    service.claims = { azp };
    expect((await finished()).result).toEqual({ kind: "identity", issuer, subject: SUBJECT });
  });

  const badTokens: [string, Record<string, unknown>, string][] = [
    ["another nonce", { nonce: "someone-elses" }, "id token nonce"],
    ["no nonce", { nonce: undefined }, "id token nonce"],
    ["another issuer", { iss: "https://other.example.test" }, "id token iss"],
    ["an expiry that has passed", { exp: now() - 1 }, "id token exp"],
    ["no expiry", { exp: undefined }, "id token exp"],
    ["an expiry that is not a number", { exp: "9999999999" }, "id token exp"],
    ["no issue time", { iat: undefined }, "id token iat"],
    ["an issue time that is not a number", { iat: "1" }, "id token iat"],
    ["no subject", { sub: undefined }, "id token sub"],
    ["an empty subject", { sub: "" }, "id token sub"],
    ["another audience", { aud: "another-client" }, "id token aud"],
    ["a second audience", { aud: [CLIENT_ID, "another-client"] }, "id token aud"],
    ["our audience twice", { aud: [CLIENT_ID, CLIENT_ID] }, "id token aud"],
    ["no audience", { aud: undefined }, "id token aud"],
    ["another authorized party", { azp: "another-client" }, "id token azp"],
    ["an empty authorized party", { azp: "" }, "id token azp"],
    ["an authorized party that is not text", { azp: [CLIENT_ID] }, "id token azp"],
  ];
  it.each(badTokens)("an ID token with %s is rejected", async (_name, claims, reason) => {
    service.claims = claims;
    expect((await finished()).result).toEqual({ kind: "rejected", reason });
  });

  it("an ID token with a wrong signature, or a key the service does not publish, is rejected", async () => {
    service.signWith = "another key";
    const wrong = { kind: "rejected", reason: "id token signature" };
    expect((await finished()).result).toEqual(wrong);
    service.signWith = "published key";
    service.kid = "unpublished";
    expect((await finished()).result).toEqual(wrong);
  });

  it("invalid_grant, and a token answer with no ID token, are rejected", async () => {
    service.tokenAnswer = { status: 400, body: { error: "invalid_grant" } };
    expect((await finished()).result).toEqual({ kind: "rejected", reason: "token" });
    service.tokenAnswer = { status: 200, body: { access_token: "access-token-9d" } };
    expect((await finished()).result).toEqual({ kind: "rejected", reason: "token" });
  });

  it("no code, an empty code and two codes are rejected without a token request", async () => {
    for (const callback of [
      [],
      [["code", ""]],
      [
        ["code", CODE],
        ["code", "x"],
      ],
    ] as const) {
      const result = (await finished(callback.map(([k, v]): [string, string] => [k, v]))).result;
      expect(result).toEqual({ kind: "rejected", reason: "code" });
    }
    expect(tokenRequests).toHaveLength(0);
  });

  it("access_denied is a cancellation; any other error is rejected, even next to a code", async () => {
    expect((await finished({ error: "access_denied" })).result).toEqual({ kind: "cancelled" });
    const other = await finished({ error: "server_error", code: CODE });
    expect(other.result).toEqual({ kind: "rejected", reason: "error" });
    expect(tokenRequests).toHaveLength(0);
  });

  describe.each([
    ["a code", [["code", CODE]], { kind: "identity" }],
    ["a cancellation", [["error", "access_denied"]], { kind: "cancelled" }],
  ] as [string, [string, string][], object][])("the issuer named next to %s", (_n, base, good) => {
    const OTHER = "https://other.example.test";
    it("is accepted when it is ours, or left out by a service that never promised it", async () => {
      expect((await finished([...base, ["iss", issuer]])).result).toMatchObject(good);
      expect((await finished(base)).result).toMatchObject(good);
      service.discovery = { authorization_response_iss_parameter_supported: true };
      expect((await finished([...base, ["iss", issuer]])).result).toMatchObject(good);
    });

    it("is rejected when it is another, given twice, or missing though promised", async () => {
      const refused = { kind: "rejected", reason: "iss" };
      const calls = tokenRequests.length;
      expect((await finished([...base, ["iss", OTHER]])).result).toEqual(refused);
      expect((await finished([...base, ["iss", issuer], ["iss", issuer]])).result).toEqual(refused);
      expect((await finished([...base, ["iss", issuer], ["iss", OTHER]])).result).toEqual(refused);
      service.discovery = { authorization_response_iss_parameter_supported: true };
      expect((await finished(base)).result).toEqual(refused);
      expect(tokenRequests).toHaveLength(calls);
    });
  });
});

describe("server code exchange: the service fails", () => {
  const steps: Step[] = ["discovery", "token", "keys"];

  it.each(steps)("a redirect and a 5xx at the %s request are unavailable", async (step) => {
    const port = signIn();
    const { attempt } = await started(port);
    for (const kind of ["redirect", "5xx"] as const) {
      service.fault = { step, kind };
      const result = await port.finish(new URLSearchParams({ code: CODE }), attempt);
      expectNothingSecret(result, attempt);
      expect(result).toEqual({ kind: "unavailable", reason: step });
      if (step === "discovery") {
        expect(await port.start()).toEqual({ kind: "unavailable", reason: step });
      }
    }
    expect([...hits.keys()].filter((path) => path.startsWith("/moved"))).toEqual([]);
  });

  it.each(steps)(
    "a stall before or during the body of the %s request ends after 5 seconds",
    async (step) => {
      const port = signIn();
      const { attempt } = await started(port);
      for (const kind of ["stall before the body", "stall during the body"] as const) {
        service.fault = { step, kind };
        const before = performance.now();
        const result = await port.finish(new URLSearchParams({ code: CODE }), attempt);
        const elapsed = performance.now() - before;
        expectNothingSecret(result, attempt);
        expect(result, kind).toEqual({ kind: "unavailable", reason: step });
        expect(elapsed, kind).toBeGreaterThan(4_900);
        expect(elapsed, kind).toBeLessThan(8_000);
      }
    },
  );

  it("a service that is not there is unavailable", async () => {
    const port = signIn({ issuer: "http://127.0.0.1:1" });
    expect(await port.start()).toEqual({ kind: "unavailable", reason: "discovery" });
  });

  it.each([
    ["names another issuer", { issuer: "https://other.example.test" }],
    ["has a plain http authorization address", { authorization_endpoint: "http://sso.test/a" }],
    ["has a plain http token address", { token_endpoint: "http://sso.test/token" }],
    ["has a plain http key address", { jwks_uri: "http://sso.test/keys" }],
    ["has no token address", { token_endpoint: undefined }],
  ])("a discovery document that %s is refused at both steps", async (_name, discovery) => {
    const port = signIn();
    const { attempt } = await started(port);
    service.discovery = discovery;
    const refused = { kind: "unavailable", reason: "discovery" };
    expect(await port.start()).toEqual(refused);
    expect(await port.finish(new URLSearchParams({ code: CODE }), attempt)).toEqual(refused);
    expect(tokenRequests).toHaveLength(0);
  });

  it("a plain http issuer off loopback is refused at once, without the secret in the message", () => {
    for (const bad of ["http://sso.example.test", "ftp://127.0.0.1", "not a url"]) {
      let error: unknown;
      try {
        signIn({ issuer: bad });
      } catch (thrown) {
        error = thrown;
      }
      expect(error, bad).toBeInstanceOf(OidcSignInConfigError);
      expect(String(error)).not.toContain(CLIENT_SECRET);
      expect((error as Error).cause).toBeUndefined();
    }
    for (const good of ["https://sso.example.test", "http://localhost:9", "http://[::1]:9"]) {
      expect(() => signIn({ issuer: good }), good).not.toThrow();
    }
  });
});
