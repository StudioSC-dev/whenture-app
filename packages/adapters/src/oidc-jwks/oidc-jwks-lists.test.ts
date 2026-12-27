import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Identity, IdentityError, type IdentityErrorReason } from "@whenture/ports";
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createOidcJwksIdentity,
  OidcDiscoveryError,
  OidcJwksConfigError,
  parseOidcJwksConfig,
} from "./index.ts";

/*
 * AC6 `OIDC lists`: two local test issuers, each a loopback HTTP server with its own key pair, its
 * own JWKS and its own discovery document.
 */

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;

interface TestIssuer {
  /** `http://127.0.0.1:<port>`; also the `iss` its tokens carry. */
  url: string;
  pair: KeyPair;
  kid: string;
  /** The JWKS URL given explicitly in `OIDC_JWKS_URL`. */
  jwksUrl: string;
  /** Requests per path, to show which route the keys came through. */
  hits: Map<string, number>;
  server: Server;
}

const AUDIENCE_WEB = "whenture-web";
const AUDIENCE_IOS = "whenture-ios";

const nowSeconds = () => Math.floor(Date.now() / 1000);

async function startIssuer(name: string): Promise<TestIssuer> {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const kid = `${name}-key`;
  const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid, alg: "ES256", use: "sig" }] };
  const hits = new Map<string, number>();
  let base = "";
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    hits.set(path, (hits.get(path) ?? 0) + 1);
    const json = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path === "/.well-known/openid-configuration") {
      // The discovered JWKS lives at another path than the explicit one, so a test can tell which
      // route the keys came through.
      return json({ issuer: base, jwks_uri: `${base}/discovered/jwks.json` });
    }
    if (path === "/jwks.json" || path === "/discovered/jwks.json") return json(jwks);
    res.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
  return { url: base, pair, kid, jwksUrl: `${base}/jwks.json`, hits, server };
}

function claims(issuer: TestIssuer, extra: JWTPayload = {}): JWTPayload {
  return {
    iss: issuer.url,
    aud: AUDIENCE_WEB,
    sub: "traveler-1",
    iat: nowSeconds(),
    exp: nowSeconds() + 600,
    ...extra,
  };
}

/** Signs with `signer`'s key; the claims decide which issuer the token says it is from. */
function sign(signer: TestIssuer, payload: JWTPayload): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "ES256", kid: signer.kid })
    .sign(signer.pair.privateKey);
}

async function reasonOf(p: Promise<unknown>): Promise<IdentityErrorReason> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(IdentityError);
  return (err as IdentityError).reason;
}

let a: TestIssuer;
let b: TestIssuer;
let unlisted: TestIssuer;

const listEnv = (jwks: "urls" | "discovery") => ({
  OIDC_ISSUER: `${a.url},${b.url}`,
  OIDC_AUDIENCE: `${AUDIENCE_WEB},${AUDIENCE_IOS}`,
  ...(jwks === "urls" ? { OIDC_JWKS_URL: `${a.jwksUrl},${b.jwksUrl}` } : {}),
});

const identityFor = (jwks: "urls" | "discovery"): Promise<Identity> =>
  createOidcJwksIdentity(parseOidcJwksConfig(listEnv(jwks)));

beforeAll(async () => {
  [a, b, unlisted] = await Promise.all([
    startIssuer("a"),
    startIssuer("b"),
    startIssuer("unlisted"),
  ]);
});

afterAll(async () => {
  for (const issuer of [a, b, unlisted]) {
    await new Promise<void>((done, fail) => issuer.server.close((e) => (e ? fail(e) : done())));
  }
});

beforeEach(() => {
  for (const issuer of [a, b, unlisted]) issuer.hits.clear();
});

describe("OIDC lists", () => {
  it("a token from either issuer with either listed audience verifies and returns (issuer, sub)", async () => {
    const identity = await identityFor("urls");
    for (const issuer of [a, b]) {
      for (const aud of [AUDIENCE_WEB, AUDIENCE_IOS]) {
        const token = await sign(issuer, claims(issuer, { aud, email: "t@example.test" }));
        expect(await identity.verify(token)).toEqual({
          issuer: issuer.url,
          subject: "traveler-1",
          email: "t@example.test",
        });
      }
    }
  });

  it("an unlisted issuer gives wrong_issuer", async () => {
    const identity = await identityFor("urls");
    // Signed by a listed issuer's key, and by the unlisted issuer's own key: both are refused.
    expect(await reasonOf(identity.verify(await sign(a, claims(unlisted))))).toBe("wrong_issuer");
    expect(await reasonOf(identity.verify(await sign(unlisted, claims(unlisted))))).toBe(
      "wrong_issuer",
    );
    const { iss: _iss, ...noIssuer } = claims(a);
    expect(await reasonOf(identity.verify(await sign(a, noIssuer)))).toBe("wrong_issuer");
  });

  it("an unlisted audience gives wrong_audience", async () => {
    const identity = await identityFor("urls");
    for (const issuer of [a, b]) {
      const token = await sign(issuer, claims(issuer, { aud: "someone-else" }));
      expect(await reasonOf(identity.verify(token))).toBe("wrong_audience");
    }
  });

  it("a token signed by issuer A's key but claiming issuer B fails", async () => {
    for (const jwks of ["urls", "discovery"] as const) {
      const identity = await identityFor(jwks);
      expect(await reasonOf(identity.verify(await sign(a, claims(b))))).toBe("bad_signature");
      expect(await reasonOf(identity.verify(await sign(b, claims(a))))).toBe("bad_signature");
    }
  });

  it("mismatched list lengths for issuers and JWKS URLs fail config parsing with a clear error", () => {
    const parse = (env: Record<string, string>) => () => parseOidcJwksConfig(env);
    expect(
      parse({ OIDC_ISSUER: `${a.url},${b.url}`, OIDC_AUDIENCE: "x", OIDC_JWKS_URL: a.jwksUrl }),
    ).toThrow(
      new OidcJwksConfigError(
        "OIDC_JWKS_URL lists 1 value(s) but OIDC_ISSUER lists 2 issuer(s); give one per issuer, in the same order as OIDC_ISSUER",
      ),
    );
    expect(
      parse({
        OIDC_ISSUER: a.url,
        OIDC_AUDIENCE: "x",
        OIDC_JWKS_URL: `${a.jwksUrl},${b.jwksUrl}`,
      }),
    ).toThrow(/OIDC_JWKS_URL lists 2 value\(s\) but OIDC_ISSUER lists 1 issuer\(s\)/);
    expect(
      parse({
        OIDC_ISSUER: `${a.url},${b.url}`,
        OIDC_AUDIENCE: "x",
        OIDC_JWKS_FILE: "/tmp/a.json",
      }),
    ).toThrow(/OIDC_JWKS_FILE lists 1 value\(s\) but OIDC_ISSUER lists 2 issuer\(s\)/);
  });

  it("list items are checked: no empty item, no repeat", () => {
    const base = { OIDC_AUDIENCE: AUDIENCE_WEB, OIDC_JWKS_URL: `${a.jwksUrl},${b.jwksUrl}` };
    expect(() => parseOidcJwksConfig({ ...base, OIDC_ISSUER: `${a.url},,${b.url}` })).toThrow(
      /OIDC_ISSUER has an empty item/,
    );
    expect(() => parseOidcJwksConfig({ ...base, OIDC_ISSUER: `${a.url},${a.url}` })).toThrow(
      /OIDC_ISSUER lists the same value more than once/,
    );
    expect(() =>
      parseOidcJwksConfig({ ...base, OIDC_ISSUER: `${a.url},${b.url}`, OIDC_AUDIENCE: "x," }),
    ).toThrow(/OIDC_AUDIENCE has an empty item/);
  });

  it("a single-value config behaves exactly as before", async () => {
    const env = { OIDC_ISSUER: a.url, OIDC_AUDIENCE: AUDIENCE_WEB, OIDC_JWKS_URL: a.jwksUrl };
    const config = parseOidcJwksConfig(env);
    expect(config).toEqual({
      issuers: [{ issuer: a.url, jwks: { kind: "url", url: new URL(a.jwksUrl) } }],
      audiences: [AUDIENCE_WEB],
    });
    const identity = await createOidcJwksIdentity(config);
    expect(await identity.verify(await sign(a, claims(a)))).toEqual({
      issuer: a.url,
      subject: "traveler-1",
      email: null,
    });
    // Each failure keeps the reason the single-issuer adapter always gave, in jose's order:
    // the signature first, then the claims.
    const cases: [JWTPayload, TestIssuer, IdentityErrorReason][] = [
      [claims(a, { iss: b.url }), a, "wrong_issuer"],
      [claims(a, { iss: b.url }), b, "bad_signature"],
      [claims(a, { aud: AUDIENCE_IOS }), a, "wrong_audience"],
      [claims(a, { exp: nowSeconds() - 60 }), a, "expired"],
      [claims(a), b, "bad_signature"],
    ];
    for (const [payload, signer, reason] of cases) {
      expect(await reasonOf(identity.verify(await sign(signer, payload)))).toBe(reason);
    }
    expect(await reasonOf(identity.verify("not-a-jwt"))).toBe("malformed");
    // With neither JWKS variable, one issuer is still a configuration error (no discovery).
    expect(() => parseOidcJwksConfig({ OIDC_ISSUER: a.url, OIDC_AUDIENCE: AUDIENCE_WEB })).toThrow(
      new OidcJwksConfigError("Set one of OIDC_JWKS_URL or OIDC_JWKS_FILE"),
    );
  });

  it("both issuers verify with explicit JWKS URLs, and again with those URLs omitted so each issuer uses discovery", async () => {
    const explicit = await identityFor("urls");
    for (const issuer of [a, b]) {
      const result = await explicit.verify(await sign(issuer, claims(issuer)));
      expect(result.issuer).toBe(issuer.url);
      expect(issuer.hits.get("/jwks.json")).toBeGreaterThan(0);
      expect(issuer.hits.has("/.well-known/openid-configuration")).toBe(false);
      expect(issuer.hits.has("/discovered/jwks.json")).toBe(false);
    }

    for (const issuer of [a, b]) issuer.hits.clear();
    const config = parseOidcJwksConfig(listEnv("discovery"));
    expect(config.issuers.map((entry) => entry.jwks)).toEqual([
      { kind: "discovery" },
      { kind: "discovery" },
    ]);
    const discovered = await createOidcJwksIdentity(config);
    // Discovery happens on first use, not at startup.
    expect(a.hits.size + b.hits.size).toBe(0);
    for (const issuer of [a, b]) {
      const result = await discovered.verify(await sign(issuer, claims(issuer)));
      expect(result.issuer).toBe(issuer.url);
      expect(issuer.hits.get("/.well-known/openid-configuration")).toBe(1);
      expect(issuer.hits.get("/discovered/jwks.json")).toBeGreaterThan(0);
      expect(issuer.hits.has("/jwks.json")).toBe(false);
    }
  });

  it("a discovery document that names another issuer is an infrastructure error, not a token fault", async () => {
    // The configured issuer differs from the `issuer` the document states (a trailing path).
    const identity = await createOidcJwksIdentity({
      issuers: [
        { issuer: `${a.url}/`, jwks: { kind: "discovery" } },
        { issuer: b.url, jwks: { kind: "discovery" } },
      ],
      audiences: [AUDIENCE_WEB],
    });
    const error = await identity.verify(await sign(a, claims(a, { iss: `${a.url}/` }))).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(OidcDiscoveryError);
  });

  it("tokens with the same sub from different issuers produce different identity keys", async () => {
    const identity = await identityFor("urls");
    const fromA = await identity.verify(await sign(a, claims(a, { sub: "same-sub" })));
    const fromB = await identity.verify(await sign(b, claims(b, { sub: "same-sub" })));
    expect(fromA.subject).toBe("same-sub");
    expect(fromB.subject).toBe("same-sub");
    const key = (v: { issuer: string; subject: string }) => JSON.stringify([v.issuer, v.subject]);
    expect(key(fromA)).not.toBe(key(fromB));
    expect([fromA.issuer, fromB.issuer]).toEqual([a.url, b.url]);
  });
});
