import { describe, expect, it } from "vitest";
import { RoutingError } from "../routing.ts";
import { FakeRouting } from "./index.ts";

const a = { lat: 1, lng: 2 };
const b = { lat: 3, lng: 4 };

describe("fake routing", () => {
  const routing = new FakeRouting([
    { from: a, to: b, mode: "transit", result: { kind: "timed", minutes: 12, meters: 3400 } },
  ]);

  it("returns the fixture, with or without a departure instant", async () => {
    const expected = { kind: "timed", minutes: 12, meters: 3400 };
    expect(await routing.estimate(a, b, "transit")).toEqual(expected);
    expect(
      await routing.estimate(a, b, "transit", { departureAt: new Date("2027-02-18T09:00:00Z") }),
    ).toEqual(expected);
  });

  it("throws no_route for an unlisted leg or mode", async () => {
    const error = await routing.estimate(a, b, "walking").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RoutingError);
    expect(error).toMatchObject({ reason: "no_route" });
    await expect(routing.estimate(b, a, "transit")).rejects.toMatchObject({ reason: "no_route" });
  });
});
