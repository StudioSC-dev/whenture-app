import { TripListResponse } from "@whenture/contracts";
import * as core from "@whenture/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Harness, harness, type TestUser } from "./harness.ts";

/* AC7: permissions and cross-trip access, the shared policy on every read. */

vi.mock("@whenture/core", async (original) => {
  const actual = await original<typeof import("@whenture/core")>();
  return { ...actual, decide: vi.fn(actual.decide) };
});

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  vi.mocked(core.decide).mockRestore();
  await h.close();
});

/** A policy that denies `trip.view` on one trip and otherwise decides as the real one does. */
async function denyViewOf(tripId: string): Promise<void> {
  const actual = await vi.importActual<typeof import("@whenture/core")>("@whenture/core");
  vi.mocked(core.decide).mockImplementation((actor, action, target) =>
    action === "trip.view" && target.tripId === tripId
      ? { allowed: false, reason: "no_applicable_allow_rule" }
      : actual.decide(actor, action, target),
  );
}

describe("permissions and cross-trip access", () => {
  it("a policy denying trip.view to an existing membership hides the trip from the list and the budget", async () => {
    const older = await h.createTrip(alice, { title: "Older" });
    const denied = await h.createTrip(alice, { title: "Denied" });
    const newer = await h.createTrip(alice, { title: "Newer" });
    const [member] = await h.owner<{ role: string }[]>`
      SELECT role FROM app.trip_member WHERE trip_id = ${denied} AND user_id = ${alice.id}`;
    expect(member?.role).toBe("admin");
    await denyViewOf(denied);

    const all = TripListResponse.parse((await h.call(alice, "GET", "/v1/trips")).body);
    expect(all.trips.map((t) => t.id)).toEqual([newer, older]);
    expect(all.nextCursor).toBeNull();

    // One row per page: the cursor still moves past the hidden trip, and every visible trip
    // appears exactly once.
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const query: string = cursor === null ? "?limit=1" : `?limit=1&cursor=${cursor}`;
      const reply = TripListResponse.parse((await h.call(alice, "GET", `/v1/trips${query}`)).body);
      seen.push(...reply.trips.map((t) => t.id));
      cursor = reply.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(seen).toEqual([newer, older]);

    const budget = await h.call(alice, "GET", `/v1/trips/${denied}/budget`);
    expect(budget.status).toBe(404);
    expect(budget.body.code).toBe("not_found");
    expect((await h.call(alice, "GET", `/v1/trips/${denied}`)).status).toBe(404);
    expect((await h.call(alice, "GET", `/v1/trips/${older}/budget`)).status).toBe(200);
    expect(vi.mocked(core.decide)).toHaveBeenCalledWith(
      expect.objectContaining({ userId: alice.id }),
      "trip.view",
      { tripId: denied },
    );
  });
});
