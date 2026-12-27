/** Who a verified sign-in token belongs to. `(issuer, subject)` is the stable key. */
export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  email: string | null;
}

export type IdentityErrorReason =
  | "malformed"
  | "bad_signature"
  | "expired"
  | "missing_claim"
  | "wrong_issuer"
  | "wrong_audience";

/** Thrown by `Identity.verify` when a token is not accepted. `reason` says why. */
export class IdentityError extends Error {
  readonly reason: IdentityErrorReason;

  constructor(reason: IdentityErrorReason, message?: string, options?: ErrorOptions) {
    super(message ?? `Token rejected: ${reason}`, options);
    this.name = "IdentityError";
    this.reason = reason;
  }
}

export interface Identity {
  /** Resolves with the token's identity, or rejects with `IdentityError`. */
  verify(token: string): Promise<VerifiedIdentity>;
}
