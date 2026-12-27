import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/*
 * A local OpenID Connect issuer for the cloud end-to-end scenarios, in process, on a loopback
 * port. It publishes a discovery document and a JWKS, shows an authorization page with one button
 * per test traveler and one to cancel, and runs the authorization code flow at its token endpoint
 * for a client with a secret (HTTP Basic) and PKCE (S256 only). ID tokens are ES256, signed with a
 * key made when the issuer starts. It is a test double, not a real issuer.
 *
 * It calls itself `localhost` while the app is on `127.0.0.1`, so a browser coming back from it
 * comes from another site, as in production. It allows no other origin to read its answers: only
 * the API may call its token endpoint.
 */

export interface TestTraveler {
  subject: string;
  name: string;
  email: string;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string | undefined;
  traveler: TestTraveler;
}

export interface TestIssuer {
  url: string;
  clientId: string;
  /** Lets the app at `origin` use `${origin}/v1/auth/callback` as its redirect URI. */
  allowOrigin(origin: string): void;
  close(): Promise<void>;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function signJwt(key: KeyObject, kid: string, claims: Record<string, unknown>): string {
  const header = base64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid }));
  const payload = base64url(JSON.stringify(claims));
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${header}.${payload}.${base64url(signature)}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

async function readBody(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

export async function startTestIssuer(options: {
  clientId: string;
  clientSecret: string;
  travelers: TestTraveler[];
}): Promise<TestIssuer> {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const kid = randomBytes(8).toString("hex");
  const jwks = {
    keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }],
  };
  const origins = new Set<string>();
  const codes = new Map<string, PendingCode>();
  let issuer = "";

  /** Requests answered so far, whoever sent them; read at `GET /test/requests`. */
  let requests = 0;

  /** The client id and secret of an `Authorization: Basic` header (RFC 6749, section 2.3.1). */
  const isOurClient = (req: IncomingMessage): boolean => {
    const encoded = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    const [id, secret] = Buffer.from(encoded, "base64")
      .toString("utf8")
      .split(":")
      .map((part) => new URLSearchParams(`v=${part}`).get("v"));
    return id === options.clientId && secret === options.clientSecret;
  };
  /** Back to the app with `params`, the form's state and the issuer's own name (RFC 9207). */
  const goBack = (res: ServerResponse, uri: string, form: URLSearchParams, params: object) => {
    const back = new URL(uri);
    const state = form.get("state");
    const all = { ...params, ...(state === null ? {} : { state }), iss: issuer };
    for (const [name, value] of Object.entries(all)) back.searchParams.set(name, value);
    res.writeHead(303, { Location: back.toString() }).end();
  };
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const redirectAllowed = (uri: string | null): uri is string => {
    if (uri === null) return false;
    try {
      const url = new URL(uri);
      return origins.has(url.origin) && url.pathname === "/v1/auth/callback" && url.search === "";
    } catch {
      return false;
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", issuer);
    if (req.method === "GET" && url.pathname === "/test/requests") {
      json(res, 200, { requests });
      return;
    }
    requests++;
    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      json(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks.json`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["ES256"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["openid", "email", "profile"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        authorization_response_iss_parameter_supported: true,
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/jwks.json") {
      json(res, 200, jwks);
      return;
    }
    if (req.method === "GET" && url.pathname === "/authorize") {
      const q = url.searchParams;
      const problems: string[] = [];
      if (q.get("response_type") !== "code") problems.push("response_type must be code");
      if (q.get("client_id") !== options.clientId) problems.push("unknown client_id");
      if (!redirectAllowed(q.get("redirect_uri"))) problems.push("redirect_uri not allowed");
      if (q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) {
        problems.push("PKCE S256 is required");
      }
      if (!(q.get("scope") ?? "").split(" ").includes("openid"))
        problems.push("scope needs openid");
      if (problems.length > 0) {
        res.writeHead(400, { "Content-Type": "text/plain" }).end(problems.join("\n"));
        return;
      }
      const hidden = [...q]
        .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
        .join("");
      const buttons = options.travelers
        .map(
          (t) =>
            `<form method="post" action="/authorize">${hidden}` +
            `<input type="hidden" name="traveler" value="${escapeHtml(t.subject)}">` +
            `<button type="submit">Sign in as ${escapeHtml(t.name)}</button></form>`,
        )
        .join("");
      const cancel =
        `<form method="post" action="/authorize">${hidden}` +
        `<button type="submit" name="cancel" value="1">Cancel</button></form>`;
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><title>Test issuer</title><h1>Test issuer</h1>${buttons}${cancel}`);
      return;
    }
    if (req.method === "POST" && url.pathname === "/authorize") {
      const form = await readBody(req);
      const traveler = options.travelers.find((t) => t.subject === form.get("traveler"));
      const redirectUri = form.get("redirect_uri");
      const cancelled = form.has("cancel");
      if (
        (!traveler && !cancelled) ||
        !redirectAllowed(redirectUri) ||
        form.get("client_id") !== options.clientId
      ) {
        res.writeHead(400, { "Content-Type": "text/plain" }).end("bad approval");
        return;
      }
      if (!traveler || cancelled) {
        goBack(res, redirectUri, form, { error: "access_denied" });
        return;
      }
      const code = randomBytes(16).toString("hex");
      codes.set(code, {
        clientId: options.clientId,
        redirectUri,
        challenge: form.get("code_challenge") ?? "",
        nonce: form.get("nonce") ?? undefined,
        traveler,
      });
      goBack(res, redirectUri, form, { code });
      return;
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const form = await readBody(req);
      if (!isOurClient(req)) {
        json(res, 401, { error: "invalid_client" });
        return;
      }
      const code = form.get("code") ?? "";
      const pending = codes.get(code);
      codes.delete(code);
      const verifier = form.get("code_verifier") ?? "";
      if (
        form.get("grant_type") !== "authorization_code" ||
        pending === undefined ||
        form.get("redirect_uri") !== pending.redirectUri ||
        createHash("sha256").update(verifier).digest("base64url") !== pending.challenge
      ) {
        json(res, 400, { error: "invalid_grant" });
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      const idToken = signJwt(privateKey, kid, {
        iss: issuer,
        sub: pending.traveler.subject,
        aud: pending.clientId,
        iat: now,
        exp: now + 600,
        ...(pending.nonce === undefined ? {} : { nonce: pending.nonce }),
        email: pending.traveler.email,
        name: pending.traveler.name,
      });
      json(res, 200, {
        access_token: randomBytes(16).toString("hex"),
        token_type: "Bearer",
        expires_in: 600,
        id_token: idToken,
        scope: "openid email profile",
      });
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://localhost:${(server.address() as AddressInfo).port}`;
  return {
    url: issuer,
    clientId: options.clientId,
    allowOrigin: (origin) => {
      origins.add(origin);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
