import { createHash, randomBytes } from "node:crypto";
import type { SignIn, SignInAttempt, SignInResult, SignInStart } from "../sign-in.ts";

const random = () => randomBytes(32).toString("base64url");

/**
 * SignIn for tests. `grant` makes a code that `finish` accepts once; any other code is rejected.
 * `error=access_denied` in the callback is a cancellation. With `available` false the service
 * cannot be reached. `starts` and `finishes` count the calls.
 */
export class FakeSignIn implements SignIn {
  static readonly URL = "https://sign-in.test/authorize";
  available = true;
  starts = 0;
  finishes = 0;
  readonly #codes = new Map<string, { issuer: string; subject: string }>();

  /** A new code for this identity. */
  grant(identity: { issuer: string; subject: string }): string {
    const code = random();
    this.#codes.set(code, { issuer: identity.issuer, subject: identity.subject });
    return code;
  }

  async start(): Promise<SignInStart> {
    this.starts++;
    if (!this.available) return { kind: "unavailable", reason: "fake" };
    const attempt = { state: random(), nonce: random(), verifier: random() };
    const url = new URL(FakeSignIn.URL);
    url.searchParams.set("state", attempt.state);
    url.searchParams.set("nonce", attempt.nonce);
    url.searchParams.set(
      "code_challenge",
      createHash("sha256").update(attempt.verifier).digest("base64url"),
    );
    return { kind: "started", url: url.toString(), attempt };
  }

  async finish(callback: URLSearchParams, _attempt: SignInAttempt): Promise<SignInResult> {
    this.finishes++;
    if (!this.available) return { kind: "unavailable", reason: "fake" };
    if (callback.get("error") === "access_denied") return { kind: "cancelled" };
    const code = callback.get("code") ?? "";
    const identity = this.#codes.get(code);
    if (identity === undefined) return { kind: "rejected", reason: "code" };
    this.#codes.delete(code);
    return { kind: "identity", ...identity };
  }
}
