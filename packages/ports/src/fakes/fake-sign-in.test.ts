import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FakeSignIn } from "./fake-sign-in.ts";

const IDENTITY = { issuer: "https://issuer.test", subject: "sub-1" };

async function started(fake: FakeSignIn) {
  const start = await fake.start();
  if (start.kind !== "started") throw new Error(start.kind);
  return start;
}

describe("FakeSignIn", () => {
  it("starts with fresh values and the S256 challenge of the verifier", async () => {
    const fake = new FakeSignIn();
    const one = await started(fake);
    const two = await started(fake);
    const values = [one, two].flatMap((s) => Object.values(s.attempt));
    expect(new Set(values).size).toBe(6);
    const params = new URL(one.url).searchParams;
    expect(params.get("state")).toBe(one.attempt.state);
    expect(params.get("nonce")).toBe(one.attempt.nonce);
    expect(params.get("code_challenge")).toBe(
      createHash("sha256").update(one.attempt.verifier).digest("base64url"),
    );
    expect(one.url).not.toContain(one.attempt.verifier);
    expect(fake.starts).toBe(2);
  });

  it("accepts a granted code once, and no other code", async () => {
    const fake = new FakeSignIn();
    const { attempt } = await started(fake);
    const callback = new URLSearchParams({ code: fake.grant(IDENTITY) });
    expect(await fake.finish(callback, attempt)).toEqual({ kind: "identity", ...IDENTITY });
    expect((await fake.finish(callback, attempt)).kind).toBe("rejected");
    expect((await fake.finish(new URLSearchParams(), attempt)).kind).toBe("rejected");
    expect(fake.finishes).toBe(3);
  });

  it("reports a cancellation, and an unreachable service at both steps", async () => {
    const fake = new FakeSignIn();
    const { attempt } = await started(fake);
    const cancelled = new URLSearchParams({ error: "access_denied" });
    expect(await fake.finish(cancelled, attempt)).toEqual({ kind: "cancelled" });
    fake.available = false;
    expect((await fake.start()).kind).toBe("unavailable");
    expect((await fake.finish(cancelled, attempt)).kind).toBe("unavailable");
  });
});
