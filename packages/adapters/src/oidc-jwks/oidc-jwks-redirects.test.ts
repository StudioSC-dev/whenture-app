import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Identity, IdentityError } from "@whenture/ports";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createOidcJwksIdentity,
  type JwksSource,
  OidcDiscoveryError,
  OidcJwksFetchError,
} from "./index.ts";

/*
 * Discovery and JWKS requests refuse redirects. One loopback server plays two issuers:
 * - `${base}`: its discovery document redirects to a copy of itself at another path;
 * - `${base}/tenant`: its discovery document is served directly, and names a JWKS URL that
 *   redirects.
 * Every redirect points at a document that would work if followed, so a failure here comes from
 * the redirect being refused, not from a bad target.
 */

const AUDIENCE = "whenture-web";
const KID = "redirect-test-key";
const nowSeconds = () => Math.floor(Date.now() / 1000);

let server: Server;
let base = "";
let tenant = "";
let privateKey: CryptoKey;
const hits = new Map<string, number>();

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  privateKey = pair.privateKey;
  const jwks = {
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: KID, alg: "ES256", use: "sig" }],
  };
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    hits.set(path, (hits.get(path) ?? 0) + 1);
    const json = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const redirect = (location: string) => res.writeHead(302, { location }).end();
    switch (path) {
      case "/.well-known/openid-configuration":
        return redirect(`${base}/moved/openid-configuration`);
      case "/moved/openid-configuration":
        return json({ issuer: base, jwks_uri: `${base}/jwks.json` });
      case "/tenant/.well-known/openid-configuration":
        return json({ issuer: tenant, jwks_uri: `${base}/jwks-redirect.json` });
      case "/jwks-redirect.json":
        return redirect(`${base}/jwks.json`);
      case "/jwks.json":
        return json(jwks);
      default:
        res.writeHead(404).end();
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  tenant = `${base}/tenant`;
});

afterAll(async () => {
  await new Promise<void>((done, fail) => server.close((e) => (e ? fail(e) : done())));
});

beforeEach(() => hits.clear());

function token(issuer: string): Promise<string> {
  return new SignJWT({
    iss: issuer,
    aud: AUDIENCE,
    sub: "traveler-1",
    iat: nowSeconds(),
    exp: nowSeconds() + 600,
  })
    .setProtectedHeader({ alg: "ES256", kid: KID })
    .sign(privateKey);
}

function identity(issuer: string, jwks: JwksSource): Promise<Identity> {
  return createOidcJwksIdentity({ issuers: [{ issuer, jwks }], audiences: [AUDIENCE] });
}

async function failure(identity: Identity, issuer: string): Promise<unknown> {
  return identity.verify(await token(issuer)).then(
    () => undefined,
    (e: unknown) => e,
  );
}

describe("OIDC requests refuse redirects", () => {
  it("the same keys verify when fetched directly, so each failure below is the refused redirect", async () => {
    const direct = await identity(base, { kind: "url", url: new URL(`${base}/jwks.json`) });
    expect((await direct.verify(await token(base))).issuer).toBe(base);
  });

  it("a redirected discovery document yields no trusted keys: a typed error, the target never read", async () => {
    const discovered = await identity(base, { kind: "discovery" });
    for (let attempt = 0; attempt < 2; attempt++) {
      const error = await failure(discovered, base);
      expect(error).toBeInstanceOf(OidcDiscoveryError);
      expect(error).not.toBeInstanceOf(IdentityError);
    }
    expect(hits.get("/.well-known/openid-configuration")).toBe(2);
    expect(hits.has("/moved/openid-configuration")).toBe(false);
    expect(hits.has("/jwks.json")).toBe(false);
  });

  it("a redirected JWKS URL given in the config yields no trusted keys: a typed error, the target never read", async () => {
    const explicit = await identity(base, {
      kind: "url",
      url: new URL(`${base}/jwks-redirect.json`),
    });
    const error = await failure(explicit, base);
    expect(error).toBeInstanceOf(OidcJwksFetchError);
    expect(error).not.toBeInstanceOf(IdentityError);
    expect(hits.get("/jwks-redirect.json")).toBeGreaterThan(0);
    expect(hits.has("/jwks.json")).toBe(false);
  });

  it("a discovered JWKS URL that redirects yields no trusted keys: a typed error, the target never read", async () => {
    const discovered = await identity(tenant, { kind: "discovery" });
    const error = await failure(discovered, tenant);
    expect(error).toBeInstanceOf(OidcJwksFetchError);
    expect(error).not.toBeInstanceOf(IdentityError);
    expect(hits.get("/tenant/.well-known/openid-configuration")).toBe(1);
    expect(hits.get("/jwks-redirect.json")).toBeGreaterThan(0);
    expect(hits.has("/jwks.json")).toBe(false);
  });
});
