import { describe, expect, it } from "vitest";
import { resetRefusal } from "../scripts/env.ts";

const local = "postgres://whenture_owner:dev@localhost:5432/whenture";

describe("db:reset guard", () => {
  it("allows a localhost database when WHENTURE_ENV is dev", () => {
    expect(resetRefusal(local, { WHENTURE_ENV: "dev" })).toBeNull();
    expect(
      resetRefusal(local.replace("localhost", "127.0.0.1"), { WHENTURE_ENV: "dev" }),
    ).toBeNull();
  });

  it("refuses without WHENTURE_ENV=dev", () => {
    expect(resetRefusal(local, {})).toMatch(/WHENTURE_ENV/);
    expect(resetRefusal(local, { WHENTURE_ENV: "production" })).toMatch(/WHENTURE_ENV/);
  });

  it("refuses any host that is not this machine", () => {
    const remote = "postgres://whenture_owner:x@postgres:5432/whenture";
    expect(resetRefusal(remote, { WHENTURE_ENV: "dev" })).toMatch(/postgres/);
    const tailnet = "postgres://whenture_owner:x@100.64.0.1:5432/whenture";
    expect(resetRefusal(tailnet, { WHENTURE_ENV: "dev" })).toMatch(/100\.64\.0\.1/);
  });
});
