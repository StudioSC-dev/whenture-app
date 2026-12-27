import { createHash, randomBytes } from "node:crypto";
import type {
  SignIn,
  SignInAttempt,
  SignInResult,
  SignInStart,
  SignInUnavailable,
} from "@whenture/ports";
import { createLocalJWKSet, errors, type JSONWebKeySet, jwtVerify } from "jose";
import { z } from "zod";
import { ALLOWED_ALGORITHMS } from "../oidc-jwks/index.ts";

export interface OidcSignInConfig {
  /** The sign-in service's issuer URL, exactly as it names itself. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Our callback's full URL, as registered at the service. */
  callbackUrl: string;
}

/** The settings cannot work. The message never holds the client secret. */
export class OidcSignInConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcSignInConfigError";
  }
}

const SCOPES = "openid email profile";
/** For each request to the service, its body included. */
const REQUEST_TIMEOUT_MS = 5_000;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** `https`, or plain `http` to this machine only. */
function isSecureUrl(value: string): boolean {
  const url = URL.parse(value);
  if (url === null) return false;
  return (
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  );
}

const secureUrl = z.string().refine(isSecureUrl);

/** The parts of the discovery document a sign-in uses. */
const Discovery = z.object({
  issuer: z.string(),
  authorization_endpoint: secureUrl,
  token_endpoint: secureUrl,
  jwks_uri: secureUrl,
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
});
type Discovery = z.infer<typeof Discovery>;

const TokenResponse = z.object({ id_token: z.string() });

const random = () => randomBytes(32).toString("base64url");
const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");
/** RFC 6749 section 2.3.1: the id and the secret are form-encoded before Basic joins them. */
const formEncode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);

const unavailable = (reason: string): SignInUnavailable => ({ kind: "unavailable", reason });
const rejected = (reason: string): SignInResult => ({ kind: "rejected", reason });

/**
 * One request to the service. No redirect is followed, so what comes back is from the address
 * asked. Null when there is no whole answer: unreachable, redirected, too slow (the body
 * included) or a status other than 2xx and 4xx. The error is dropped on purpose: its message or
 * cause could hold what was sent.
 */
async function request(url: string, init: RequestInit = {}): Promise<Response | null> {
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const refused = response.status >= 400 && response.status < 500;
    if (!response.ok && !refused) {
      await response.body?.cancel();
      return null;
    }
    const body = await response.arrayBuffer();
    return new Response(body, { status: response.status });
  } catch {
    return null;
  }
}

/** The body as JSON, or undefined when it is not JSON. */
async function json(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

/** Whether our client id is the token's only audience, as text or as a list of one. */
function isOnlyAudience(aud: unknown, clientId: string): boolean {
  if (Array.isArray(aud)) return aud.length === 1 && aud[0] === clientId;
  return aud === clientId;
}

/**
 * Where the client secret goes: Basic when the service lists it or lists nothing (the standard's
 * default), the form when only that is listed, null when the service takes neither.
 */
function authenticate(
  config: OidcSignInConfig,
  methods: readonly string[] = ["client_secret_basic"],
): { headers: Record<string, string>; fields: Record<string, string> } | null {
  const { clientId, clientSecret } = config;
  if (methods.includes("client_secret_basic")) {
    const pair = `${formEncode(clientId)}:${formEncode(clientSecret)}`;
    return {
      headers: { Authorization: `Basic ${Buffer.from(pair).toString("base64")}` },
      fields: {},
    };
  }
  if (methods.includes("client_secret_post")) {
    return { headers: {}, fields: { client_id: clientId, client_secret: clientSecret } };
  }
  return null;
}

/**
 * SignIn over standard OpenID Connect: the authorization code flow with PKCE (S256) and a client
 * secret, for any issuer with a discovery document. The document and the keys are read afresh for
 * each sign-in, so a changed address or key needs no restart. Every token is dropped once the ID
 * token is checked.
 */
export class OidcSignIn implements SignIn {
  readonly #config: OidcSignInConfig;

  constructor(config: OidcSignInConfig) {
    if (!isSecureUrl(config.issuer)) {
      throw new OidcSignInConfigError(
        "The sign-in issuer must be an https URL; plain http is only allowed for loopback hosts",
      );
    }
    this.#config = { ...config };
  }

  async start(): Promise<SignInStart> {
    const discovery = await this.#discover();
    if (discovery === null) return unavailable("discovery");
    const attempt: SignInAttempt = { state: random(), nonce: random(), verifier: random() };
    const url = new URL(discovery.authorization_endpoint);
    const params = {
      client_id: this.#config.clientId,
      redirect_uri: this.#config.callbackUrl,
      response_type: "code",
      scope: SCOPES,
      code_challenge: sha256(attempt.verifier),
      code_challenge_method: "S256",
      state: attempt.state,
      nonce: attempt.nonce,
      prompt: "select_account",
    };
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    return { kind: "started", url: url.toString(), attempt };
  }

  async finish(callback: URLSearchParams, attempt: SignInAttempt): Promise<SignInResult> {
    const discovery = await this.#discover();
    if (discovery === null) return unavailable("discovery");
    if (!this.#isOurIssuer(callback.getAll("iss"), discovery)) return rejected("iss");

    const failure = callback.getAll("error");
    if (failure.length > 0) {
      return failure.length === 1 && failure[0] === "access_denied"
        ? { kind: "cancelled" }
        : rejected("error");
    }
    const [code, ...more] = callback.getAll("code");
    if (!code || more.length > 0) return rejected("code");

    const auth = authenticate(this.#config, discovery.token_endpoint_auth_methods_supported);
    if (auth === null) return rejected("client authentication");
    const answer = await request(discovery.token_endpoint, {
      method: "POST",
      headers: { Accept: "application/json", ...auth.headers },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.#config.callbackUrl,
        code_verifier: attempt.verifier,
        ...auth.fields,
      }),
    });
    if (answer === null) return unavailable("token");
    if (!answer.ok) return rejected("token");
    const tokens = TokenResponse.safeParse(await json(answer));
    if (!tokens.success) return rejected("token");
    return await this.#check(tokens.data.id_token, attempt.nonce, discovery.jwks_uri);
  }

  /** At most one `iss`, exactly one when the service promises it, and it must be our issuer. */
  #isOurIssuer(given: readonly string[], discovery: Discovery): boolean {
    if (given.length === 0) return !discovery.authorization_response_iss_parameter_supported;
    return given.length === 1 && given[0] === this.#config.issuer;
  }

  /** The discovery document, or null when it cannot be read or does not describe our issuer. */
  async #discover(): Promise<Discovery | null> {
    const { issuer } = this.#config;
    const answer = await request(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, {
      headers: { Accept: "application/json" },
    });
    if (!answer?.ok) return null;
    const document = Discovery.safeParse(await json(answer));
    return document.success && document.data.issuer === issuer ? document.data : null;
  }

  /** The one check of the ID token. Only its issuer and subject leave this function. */
  async #check(idToken: string, nonce: string, jwksUri: string): Promise<SignInResult> {
    const { issuer, clientId } = this.#config;
    const answer = await request(jwksUri, { headers: { Accept: "application/json" } });
    if (!answer?.ok) return unavailable("keys");
    let keys: ReturnType<typeof createLocalJWKSet>;
    try {
      keys = createLocalJWKSet((await json(answer)) as JSONWebKeySet);
    } catch {
      return unavailable("keys");
    }
    try {
      // With the claims required, jose also refuses an `exp` or `iat` that is not a number.
      const { payload } = await jwtVerify(idToken, keys, {
        issuer,
        algorithms: [...ALLOWED_ALGORITHMS],
        requiredClaims: ["exp", "iat"],
      });
      if (!isOnlyAudience(payload.aud, clientId)) return rejected("id token aud");
      // The client the token was issued to. A service may leave it out.
      if (payload.azp !== undefined && payload.azp !== clientId) return rejected("id token azp");
      if (payload.nonce !== nonce) return rejected("id token nonce");
      if (typeof payload.sub !== "string" || payload.sub === "") return rejected("id token sub");
      return { kind: "identity", issuer, subject: payload.sub };
    } catch (error) {
      const claim =
        error instanceof errors.JWTExpired || error instanceof errors.JWTClaimValidationFailed
          ? error.claim
          : "signature";
      return rejected(`id token ${claim}`);
    }
  }
}
