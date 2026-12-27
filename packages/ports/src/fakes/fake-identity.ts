import { type Identity, IdentityError, type VerifiedIdentity } from "../identity.ts";

/**
 * Identity for tests: a map from token string to result. A token that is not in the map is
 * rejected with `IdentityError` reason `malformed`.
 */
export class FakeIdentity implements Identity {
  readonly #tokens: Map<string, VerifiedIdentity>;

  constructor(tokens: Iterable<readonly [string, VerifiedIdentity]> = []) {
    this.#tokens = new Map();
    for (const [token, identity] of tokens) this.#tokens.set(token, { ...identity });
  }

  async verify(token: string): Promise<VerifiedIdentity> {
    const identity = this.#tokens.get(token);
    if (!identity) throw new IdentityError("malformed", "Unknown token");
    return { ...identity };
  }
}
