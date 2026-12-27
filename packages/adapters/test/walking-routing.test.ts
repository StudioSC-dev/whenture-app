import { type Routing, RoutingError } from "@whenture/ports";
import { describe, expect, it } from "vitest";
import { WalkingEstimateRouting } from "../src/walking-routing/index.ts";

const from = { lat: 35.7147651, lng: 139.7966553 };
const to = { lat: 35.7100627, lng: 139.8107004 };

describe("walking estimate routing", () => {
  const routing: Routing = new WalkingEstimateRouting();

  it("labels the result kind estimate, with the hand-worked Senso-ji to Skytree numbers", async () => {
    const result = await routing.estimate(from, to, "walking");
    expect(result.kind).toBe("estimate");
    expect(result.minutes).toBe(24);
    expect(result.meters).toBeCloseTo(1783.1364, 3);
  });

  it("gives 0 metres and 0 minutes for identical points", async () => {
    expect(await routing.estimate(from, from, "walking")).toEqual({
      kind: "estimate",
      minutes: 0,
      meters: 0,
    });
  });

  it.each(["transit", "driving"] as const)("rejects %s as unsupported_mode", async (mode) => {
    await expect(routing.estimate(from, to, mode)).rejects.toBeInstanceOf(RoutingError);
    await expect(routing.estimate(from, to, mode)).rejects.toMatchObject({
      reason: "unsupported_mode",
    });
  });
});
