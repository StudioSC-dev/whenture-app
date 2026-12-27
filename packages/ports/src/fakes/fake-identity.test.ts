import { describe, expect, it } from "vitest";
import { type Identity, IdentityError } from "../identity.ts";
import { FakeIdentity } from "./index.ts";

describe("FakeIdentity", () => {
  it("returns_mapped_identity", async () => {
    const identity: Identity = new FakeIdentity([
      ["tok-a", { issuer: "https://issuer.test", subject: "user-a", email: "a@example.test" }],
      ["tok-b", { issuer: "https://issuer.test", subject: "user-b", email: null }],
    ]);
    expect(await identity.verify("tok-a")).toEqual({
      issuer: "https://issuer.test",
      subject: "user-a",
      email: "a@example.test",
    });
    expect(await identity.verify("tok-b")).toEqual({
      issuer: "https://issuer.test",
      subject: "user-b",
      email: null,
    });
  });

  it("rejects_unmapped_token", async () => {
    const identity: Identity = new FakeIdentity([
      ["tok-a", { issuer: "https://issuer.test", subject: "user-a", email: null }],
    ]);
    const err = await identity.verify("tok-x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IdentityError);
    expect((err as IdentityError).reason).toBe("malformed");
  });
});
