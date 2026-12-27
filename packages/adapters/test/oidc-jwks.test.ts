import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Identity, IdentityError, type IdentityErrorReason } from "@whenture/ports";
import { exportJWK, exportSPKI, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createOidcJwksIdentity,
  OidcJwksConfigError,
  parseOidcJwksConfig,
} from "../src/oidc-jwks/index.ts";

const ISSUER = "https://issuer.test";
const AUDIENCE = "whenture-api";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

type Alg = "ES256" | "RS256";
type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;

interface TestKey {
  alg: Alg;
  kid: string;
  pair: KeyPair;
  jwks: { keys: unknown[] };
}

async function makeKey(alg: Alg): Promise<TestKey> {
  const pair = await generateKeyPair(alg, { extractable: true });
  const kid = `test-${alg.toLowerCase()}`;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid, alg, use: "sig" };
  return { alg, kid, pair, jwks: { keys: [jwk] } };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

function validClaims(): JWTPayload {
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: "user-123",
    email: "someone@example.test",
    iat: nowSeconds(),
    exp: nowSeconds() + 600,
  };
}

/** Signs exactly the given claims; nothing is added or defaulted. */
async function sign(key: TestKey, claims: JWTPayload): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: key.alg, kid: key.kid })
    .sign(key.pair.privateKey);
}

const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

let dir: string;
let es256: TestKey;
let rs256: TestKey;
let server: Server;
let serverJwks: { keys: unknown[] } = { keys: [] };
let jwksUrl: string;

async function fileIdentity(key: TestKey): Promise<Identity> {
  const path = join(dir, `${key.kid}.json`);
  await writeFile(path, JSON.stringify(key.jwks));
  return createOidcJwksIdentity(
    parseOidcJwksConfig({ OIDC_ISSUER: ISSUER, OIDC_AUDIENCE: AUDIENCE, OIDC_JWKS_FILE: path }),
  );
}

async function urlIdentity(key: TestKey): Promise<Identity> {
  serverJwks = key.jwks;
  return createOidcJwksIdentity(
    parseOidcJwksConfig({ OIDC_ISSUER: ISSUER, OIDC_AUDIENCE: AUDIENCE, OIDC_JWKS_URL: jwksUrl }),
  );
}

async function reasonOf(p: Promise<unknown>): Promise<IdentityErrorReason> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(IdentityError);
  return (err as IdentityError).reason;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "whenture-oidc-"));
  es256 = await makeKey("ES256");
  rs256 = await makeKey("RS256");
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(serverJwks));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  jwksUrl = `http://127.0.0.1:${port}/jwks.json`;
});

afterAll(async () => {
  await new Promise<void>((done, fail) => server.close((e) => (e ? fail(e) : done())));
  await rm(dir, { recursive: true, force: true });
});

describe("oidc-jwks identity", () => {
  it("verifies_signed_identity", async () => {
    const identity = await fileIdentity(es256);
    expect(await identity.verify(await sign(es256, validClaims()))).toEqual({
      issuer: ISSUER,
      subject: "user-123",
      email: "someone@example.test",
    });
  });

  it("returns_null_without_email", async () => {
    const identity = await fileIdentity(es256);
    const { email: _email, ...claims } = validClaims();
    expect(await identity.verify(await sign(es256, claims))).toEqual({
      issuer: ISSUER,
      subject: "user-123",
      email: null,
    });
  });

  it.each([
    ["ES256", "file"],
    ["RS256", "file"],
    ["ES256", "url"],
    ["RS256", "url"],
  ] as const)("verifies_supported_algorithm_and_jwks_source (%s via %s)", async (alg, source) => {
    const key = alg === "ES256" ? es256 : rs256;
    const identity = source === "file" ? await fileIdentity(key) : await urlIdentity(key);
    const result = await identity.verify(await sign(key, validClaims()));
    expect(result).toEqual({ issuer: ISSUER, subject: "user-123", email: "someone@example.test" });
  });

  const invalidCases: [string, () => Promise<string>, IdentityErrorReason][] = [
    [
      "tampered signature",
      async () => {
        const [h, p, s = ""] = (await sign(es256, validClaims())).split(".");
        const i = Math.floor(s.length / 2);
        const flipped = s[i] === "A" ? "B" : "A";
        return `${h}.${p}.${s.slice(0, i)}${flipped}${s.slice(i + 1)}`;
      },
      "bad_signature",
    ],
    ["expired token", () => sign(es256, { ...validClaims(), exp: nowSeconds() - 60 }), "expired"],
    [
      "wrong issuer",
      () => sign(es256, { ...validClaims(), iss: "https://other-issuer.test" }),
      "wrong_issuer",
    ],
    [
      "wrong audience",
      () => sign(es256, { ...validClaims(), aud: "someone-else" }),
      "wrong_audience",
    ],
    [
      "alg none",
      async () => `${b64url({ alg: "none", kid: es256.kid })}.${b64url(validClaims())}.`,
      "malformed",
    ],
    [
      "HS256 signed with the public key as the secret",
      async () => {
        const secret = new TextEncoder().encode(await exportSPKI(es256.pair.publicKey));
        return new SignJWT(validClaims())
          .setProtectedHeader({ alg: "HS256", kid: es256.kid })
          .sign(secret);
      },
      "malformed",
    ],
    ["not a compact JWT", async () => "not-a-jwt", "malformed"],
  ];

  it.each(invalidCases)("rejects_invalid_token (%s)", async (_name, makeToken, reason) => {
    const identity = await fileIdentity(es256);
    expect(await reasonOf(identity.verify(await makeToken()))).toBe(reason);
  });

  const claimCases: [string, (c: JWTPayload) => JWTPayload][] = [
    ["no exp", ({ exp: _exp, ...c }) => c],
    ["non-numeric exp", (c) => ({ ...c, exp: String(c.exp) as unknown as number })],
    ["no sub", ({ sub: _sub, ...c }) => c],
    ["empty sub", (c) => ({ ...c, sub: "" })],
  ];

  it.each(claimCases)("rejects_missing_or_invalid_required_claim (%s)", async (_name, change) => {
    const identity = await fileIdentity(es256);
    const token = await sign(es256, change(validClaims()));
    expect(await reasonOf(identity.verify(token))).toBe("missing_claim");
  });

  it.each([
    [
      "both set",
      { OIDC_JWKS_URL: "https://issuer.test/jwks.json", OIDC_JWKS_FILE: "/tmp/jwks.json" },
    ],
    ["neither set", {}],
  ] as const)("rejects_ambiguous_or_missing_jwks_source (%s)", (_name, source) => {
    expect(() =>
      parseOidcJwksConfig({ OIDC_ISSUER: ISSUER, OIDC_AUDIENCE: AUDIENCE, ...source }),
    ).toThrow(OidcJwksConfigError);
  });

  const jwksEnv = (url: string) => ({
    OIDC_ISSUER: ISSUER,
    OIDC_AUDIENCE: AUDIENCE,
    OIDC_JWKS_URL: url,
  });

  it("accepts_https_jwks_url_for_any_host", () => {
    expect(() =>
      parseOidcJwksConfig(jwksEnv("https://issuer.example.com/jwks.json")),
    ).not.toThrow();
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])("accepts_http_jwks_url_on_loopback (%s)", (host) => {
    expect(() => parseOidcJwksConfig(jwksEnv(`http://${host}:8080/jwks.json`))).not.toThrow();
  });

  it("rejects_http_jwks_url_on_non_loopback_host", () => {
    expect(() => parseOidcJwksConfig(jwksEnv("http://issuer.example.com/jwks.json"))).toThrow(
      /OIDC_JWKS_URL.*https/,
    );
  });

  it("rejects_non_http_jwks_url_scheme", () => {
    expect(() => parseOidcJwksConfig(jwksEnv("ftp://localhost/jwks.json"))).toThrow(
      OidcJwksConfigError,
    );
  });

  it("enforces_jose_import_boundary", () => {
    const out = execFileSync(
      "grep",
      [
        "-rnE",
        "--include=*.ts",
        "--exclude-dir=node_modules",
        "--exclude-dir=dist",
        "[\"']jose[\"']",
        "packages",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    const paths = [
      ...new Set(
        out
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split(":")[0] ?? ""),
      ),
    ];
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      const allowed =
        path.startsWith("packages/adapters/src/oidc-jwks/") ||
        path.startsWith("packages/adapters/src/oidc-sign-in/") ||
        path === "packages/adapters/test/oidc-jwks.test.ts" ||
        path === "packages/adapters/test/oidc-sign-in.test.ts";
      expect(allowed, `jose imported outside the allowed paths: ${path}`).toBe(true);
    }
  });
});
