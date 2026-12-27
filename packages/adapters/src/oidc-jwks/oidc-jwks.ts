import { readFile } from "node:fs/promises";
import { type Identity, IdentityError, type VerifiedIdentity } from "@whenture/ports";
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  errors,
  type FetchImplementation,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
  jwtVerify,
} from "jose";

/** Only asymmetric algorithms. `none` and every HMAC algorithm are refused. */
export const ALLOWED_ALGORITHMS = ["ES256", "RS256"] as const;

/**
 * Where one issuer's signing keys come from: a JWKS URL, a local JWKS file, or the `jwks_uri` in
 * the issuer's OpenID Connect discovery document.
 */
export type JwksSource =
  | { kind: "url"; url: URL }
  | { kind: "file"; path: string }
  | { kind: "discovery" };

export interface OidcIssuerConfig {
  issuer: string;
  jwks: JwksSource;
}

/**
 * Every accepted issuer, each with its own keys, and every accepted audience. A token verifies
 * when its issuer is listed and its audience is listed.
 */
export interface OidcJwksConfig {
  issuers: OidcIssuerConfig[];
  audiences: string[];
}

export class OidcJwksConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcJwksConfigError";
  }
}

/** The issuer's discovery document could not be read or does not describe this issuer. */
export class OidcDiscoveryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OidcDiscoveryError";
  }
}

/** An issuer's JWKS could not be fetched: unreachable, or it answered with a redirect. */
export class OidcJwksFetchError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OidcJwksFetchError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * A comma-separated variable as a list of trimmed values. An empty or blank variable counts as
 * unset. An empty item (`a,,b` or a trailing comma) and a repeated item are errors.
 */
function list(env: Env, name: string): string[] | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const items = raw.split(",").map((item) => item.trim());
  if (items.some((item) => item === "")) {
    throw new OidcJwksConfigError(`${name} has an empty item; separate values with single commas`);
  }
  if (new Set(items).size !== items.length) {
    throw new OidcJwksConfigError(`${name} lists the same value more than once`);
  }
  return items;
}

/** Hosts where plain http is acceptable, since the traffic never leaves the machine. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** An http or https URL; plain http only on a loopback host. `name` goes into the messages. */
function httpUrl(value: string, name: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new OidcJwksConfigError(`${name} is not a valid URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new OidcJwksConfigError(`${name} must be an http or https URL`);
  }
  if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new OidcJwksConfigError(
      `${name} must use https; plain http is only allowed for loopback hosts (localhost, 127.0.0.1, [::1])`,
    );
  }
  return parsed;
}

function sameLength(name: string, values: string[], issuers: string[]): void {
  if (values.length === issuers.length) return;
  throw new OidcJwksConfigError(
    `${name} lists ${values.length} value(s) but OIDC_ISSUER lists ${issuers.length} issuer(s); give one per issuer, in the same order as OIDC_ISSUER`,
  );
}

/**
 * Reads `OIDC_ISSUER` and `OIDC_AUDIENCE`, each one value or a comma-separated list, and where
 * each issuer's keys come from:
 * - `OIDC_JWKS_URL` or `OIDC_JWKS_FILE` (not both), one value per issuer in `OIDC_ISSUER` order;
 * - with neither set and two or more issuers, each issuer's discovery document.
 *
 * One issuer keeps the original rule: exactly one of `OIDC_JWKS_URL` or `OIDC_JWKS_FILE`. An empty
 * or blank value counts as unset. Throws `OidcJwksConfigError` on any problem.
 */
export function parseOidcJwksConfig(env: Env): OidcJwksConfig {
  const issuers = list(env, "OIDC_ISSUER");
  const audiences = list(env, "OIDC_AUDIENCE");
  const urls = list(env, "OIDC_JWKS_URL");
  const files = list(env, "OIDC_JWKS_FILE");
  if (!issuers) throw new OidcJwksConfigError("OIDC_ISSUER is required");
  if (!audiences) throw new OidcJwksConfigError("OIDC_AUDIENCE is required");
  if (urls && files) {
    throw new OidcJwksConfigError("Set only one of OIDC_JWKS_URL and OIDC_JWKS_FILE, not both");
  }
  if (files) {
    sameLength("OIDC_JWKS_FILE", files, issuers);
    return {
      issuers: issuers.map((issuer, i) => ({
        issuer,
        jwks: { kind: "file", path: files[i] as string },
      })),
      audiences,
    };
  }
  if (urls) {
    sameLength("OIDC_JWKS_URL", urls, issuers);
    return {
      issuers: issuers.map((issuer, i) => ({
        issuer,
        jwks: { kind: "url", url: httpUrl(urls[i] as string, "OIDC_JWKS_URL") },
      })),
      audiences,
    };
  }
  if (issuers.length === 1) {
    throw new OidcJwksConfigError("Set one of OIDC_JWKS_URL or OIDC_JWKS_FILE");
  }
  for (const issuer of issuers) httpUrl(issuer, "OIDC_ISSUER (used for discovery)");
  return { issuers: issuers.map((issuer) => ({ issuer, jwks: { kind: "discovery" } })), audiences };
}

const DISCOVERY_TIMEOUT_MS = 5_000;

/**
 * Discovery and JWKS requests refuse every redirect, so the keys that check tokens come straight
 * from the configured or discovered URL, over the transport that URL names, and never from
 * wherever a redirect points (an https URL redirected to plain http, say).
 */
const NO_REDIRECTS = { redirect: "error" } as const satisfies RequestInit;

/**
 * jose's JWKS fetch with redirects refused. A timeout is passed on as is, so jose still reports it
 * as its own timeout; any other failure, a redirect included, is an `OidcJwksFetchError`.
 */
const jwksFetch: FetchImplementation = async (url, options) => {
  try {
    return await fetch(url, { ...options, ...NO_REDIRECTS });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw error;
    throw new OidcJwksFetchError(`Cannot fetch the JWKS at ${url}`, { cause: error });
  }
};

function remoteKeySet(url: URL): JWTVerifyGetKey {
  return createRemoteJWKSet(url, { [customFetch]: jwksFetch });
}

/** The `jwks_uri` from the issuer's discovery document, which must name this exact issuer. */
async function discoverJwksUrl(issuer: string): Promise<URL> {
  const url = `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
  let document: unknown;
  try {
    const response = await fetch(url, {
      ...NO_REDIRECTS,
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    document = await response.json();
  } catch (error) {
    throw new OidcDiscoveryError(`Cannot read the discovery document of ${issuer}`, {
      cause: error,
    });
  }
  const fields = (document ?? {}) as { issuer?: unknown; jwks_uri?: unknown };
  if (fields.issuer !== issuer) {
    throw new OidcDiscoveryError(`The discovery document of ${issuer} names another issuer`);
  }
  if (typeof fields.jwks_uri !== "string") {
    throw new OidcDiscoveryError(`The discovery document of ${issuer} has no jwks_uri`);
  }
  try {
    return httpUrl(fields.jwks_uri, "jwks_uri");
  } catch (error) {
    throw new OidcDiscoveryError(`The discovery document of ${issuer} has an unusable jwks_uri`, {
      cause: error,
    });
  }
}

/**
 * Keys found through discovery, looked up on first use rather than at startup, so one issuer
 * being unreachable does not stop the process. A failed lookup is retried on the next token.
 */
function discoveredKeySet(issuer: string): JWTVerifyGetKey {
  let keys: Promise<JWTVerifyGetKey> | undefined;
  return async (header, token) => {
    keys ??= discoverJwksUrl(issuer).then(remoteKeySet);
    let resolved: JWTVerifyGetKey;
    try {
      resolved = await keys;
    } catch (error) {
      keys = undefined;
      throw error;
    }
    return resolved(header, token);
  };
}

async function keySet(issuer: string, source: JwksSource): Promise<JWTVerifyGetKey> {
  if (source.kind === "url") return remoteKeySet(source.url);
  if (source.kind === "discovery") return discoveredKeySet(issuer);
  const jwks = JSON.parse(await readFile(source.path, "utf8")) as JSONWebKeySet;
  return createLocalJWKSet(jwks);
}

/** Maps a jose verification failure to an `IdentityError`. Anything else is rethrown as is. */
function toIdentityError(err: unknown): unknown {
  if (err instanceof errors.JWTExpired)
    return new IdentityError("expired", undefined, { cause: err });
  if (err instanceof errors.JWTClaimValidationFailed) {
    if (err.claim === "iss") return new IdentityError("wrong_issuer", undefined, { cause: err });
    if (err.claim === "aud") return new IdentityError("wrong_audience", undefined, { cause: err });
    if (err.claim === "exp" || err.claim === "sub") {
      return new IdentityError("missing_claim", undefined, { cause: err });
    }
    return new IdentityError("malformed", undefined, { cause: err });
  }
  if (
    err instanceof errors.JWSSignatureVerificationFailed ||
    err instanceof errors.JWKSNoMatchingKey
  ) {
    return new IdentityError("bad_signature", undefined, { cause: err });
  }
  if (
    err instanceof errors.JOSEAlgNotAllowed ||
    err instanceof errors.JWSInvalid ||
    err instanceof errors.JWTInvalid ||
    err instanceof errors.JOSENotSupported
  ) {
    return new IdentityError("malformed", undefined, { cause: err });
  }
  // JWKS fetch failures, timeouts and bad key sets are infrastructure errors, not token faults.
  return err;
}

interface IssuerKeys {
  issuer: string;
  keys: JWTVerifyGetKey;
}

/**
 * The issuer whose keys check the token. With one issuer that is always it, so a single-value
 * config behaves as it always has. With several, the token's unverified `iss` picks one; an
 * unlisted or missing `iss` is `wrong_issuer`. The signature is then checked against that issuer's
 * keys only, so a token signed by one issuer but claiming another fails.
 */
function issuerFor(token: string, byIssuer: ReadonlyMap<string, IssuerKeys>): IssuerKeys {
  const [only, ...rest] = byIssuer.values();
  if (only && rest.length === 0) return only;
  let iss: unknown;
  try {
    ({ iss } = decodeJwt(token));
  } catch (err) {
    throw new IdentityError("malformed", undefined, { cause: err });
  }
  const found = typeof iss === "string" ? byIssuer.get(iss) : undefined;
  if (!found) throw new IdentityError("wrong_issuer");
  return found;
}

/**
 * Identity backed by any OpenID Connect issuers: checks the JWT signature against the claimed
 * issuer's JWKS (remote and cached by jose, found through discovery, or a local file read once),
 * then issuer, audience and expiry. A numeric `exp` and a non-empty string `sub` are required.
 * `(issuer, sub)` is the identity key.
 */
export async function createOidcJwksIdentity(config: OidcJwksConfig): Promise<Identity> {
  const byIssuer = new Map<string, IssuerKeys>();
  for (const { issuer, jwks } of config.issuers) {
    byIssuer.set(issuer, { issuer, keys: await keySet(issuer, jwks) });
  }
  const audiences = [...config.audiences];
  return {
    async verify(token: string): Promise<VerifiedIdentity> {
      const { issuer, keys } = issuerFor(token, byIssuer);
      let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
      try {
        ({ payload } = await jwtVerify(token, keys, {
          issuer,
          audience: audiences,
          algorithms: [...ALLOWED_ALGORITHMS],
          requiredClaims: ["exp", "sub"],
        }));
      } catch (err) {
        throw toIdentityError(err);
      }
      if (typeof payload.exp !== "number") throw new IdentityError("missing_claim", '"exp"');
      if (typeof payload.sub !== "string" || payload.sub === "") {
        throw new IdentityError("missing_claim", '"sub"');
      }
      return {
        issuer,
        subject: payload.sub,
        email: typeof payload.email === "string" ? payload.email : null,
      };
    },
  };
}
