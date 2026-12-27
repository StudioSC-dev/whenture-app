/**
 * What one sign-in attempt must remember until its callback. Fresh, independent, random values;
 * they belong to the browser that started the attempt, and the caller keeps them there.
 */
export interface SignInAttempt {
  /** Comes back in the callback. The caller compares it before it calls `finish`. */
  state: string;
  /** Comes back inside the signed ID token. */
  nonce: string;
  /** The PKCE secret. Only its hash leaves with the browser. */
  verifier: string;
}

/**
 * The service could not be used: unreachable, too slow, or answering wrongly. `reason` is a fixed
 * word for the step that failed, never a value from the sign-in.
 */
export interface SignInUnavailable {
  kind: "unavailable";
  reason: string;
}

export type SignInStart =
  /** Send the browser to `url` and keep `attempt` for its callback. */
  { kind: "started"; url: string; attempt: SignInAttempt } | SignInUnavailable;

export type SignInResult =
  | { kind: "identity"; issuer: string; subject: string }
  /** The traveler said no on the service's own page. */
  | { kind: "cancelled" }
  /** The callback or what the service returned for it fails a check; `reason` is a fixed word. */
  | { kind: "rejected"; reason: string }
  | SignInUnavailable;

/** Signs a browser in at an outside service, with a redirect there and a callback here. */
export interface SignIn {
  start(): Promise<SignInStart>;
  /**
   * Turns the callback's query parameters into an identity. `state` must already match. Every
   * failure is a result, not an exception, and nothing the service issued is returned or kept.
   */
  finish(callback: URLSearchParams, attempt: SignInAttempt): Promise<SignInResult>;
}
