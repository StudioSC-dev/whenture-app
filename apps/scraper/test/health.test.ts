import { MemoryBlobStore } from "@whenture/ports/fakes";
import { describe, expect, it } from "vitest";
import {
  isRestartLoop,
  lowSuccess,
  recordStartup,
  STALE_ROUTE_HOURS,
  staleRoutes,
} from "../src/health/alerts.ts";
import { nextSourceStep } from "../src/jobs/backoff.ts";
import { NO_PAGE } from "../src/jobs/runner.ts";

describe("NO_PAGE", () => {
  it("throws if a source that declared needsPage: false touches it", () => {
    expect(() => NO_PAGE.goto).toThrow(/needsPage: false/);
  });
});

describe("back-off steps", () => {
  it("pauses at once on a block, on the third failure in a row otherwise", () => {
    expect(nextSourceStep(2, "ok")).toEqual({ consecutiveFailures: 0, pause: null });
    expect(nextSourceStep(0, "blocked")).toEqual({ consecutiveFailures: 0, pause: "blocked" });
    expect(nextSourceStep(0, "error")).toEqual({ consecutiveFailures: 1, pause: null });
    expect(nextSourceStep(1, "timeout")).toEqual({ consecutiveFailures: 2, pause: null });
    expect(nextSourceStep(2, "parse_error")).toEqual({ consecutiveFailures: 0, pause: "failures" });
  });
});

describe("alert rules", () => {
  const now = new Date("2026-11-17T12:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

  it("flags routes with no observation in 36 hours", () => {
    const rows = [
      { routeId: "a", destination: "Tokyo", lastObservedAt: hoursAgo(2) },
      { routeId: "b", destination: "Coron", lastObservedAt: hoursAgo(STALE_ROUTE_HOURS + 1) },
      { routeId: "c", destination: "Siargao", lastObservedAt: null },
    ];
    expect(staleRoutes(rows, now, hoursAgo(1)).map((r) => r.routeId)).toEqual(["b"]);
    // A route that never had data counts once the process has been up for 36 hours.
    expect(staleRoutes(rows, now, hoursAgo(40)).map((r) => r.routeId)).toEqual(["b", "c"]);
  });

  it("flags a day's success rate under 90%", () => {
    expect(
      lowSuccess([
        { source: "stub", total: 10, ok: 9 },
        { source: "google_flights", total: 10, ok: 8 },
        { source: "agoda", total: 0, ok: 0 },
      ]).map((s) => s.source),
    ).toEqual(["google_flights"]);
  });

  it("detects a restart loop from startup markers", async () => {
    expect(isRestartLoop([hoursAgo(0.05), hoursAgo(0.1)], now)).toBe(false);
    expect(isRestartLoop([hoursAgo(0.05), hoursAgo(0.1), hoursAgo(0.15)], now)).toBe(true);

    const store = new MemoryBlobStore();
    const first = await recordStartup(store, "homelab-1", hoursAgo(2));
    expect(first).toEqual({ loop: false, recentStarts: 1 });
    await recordStartup(store, "homelab-1", new Date(now.getTime() - 120_000));
    await recordStartup(store, "homelab-1", new Date(now.getTime() - 60_000));
    const third = await recordStartup(store, "homelab-1", now);
    expect(third).toEqual({ loop: true, recentStarts: 3 });
    const keys: string[] = [];
    for await (const k of store.list("health/startups/homelab-1/")) keys.push(k);
    // The marker from two hours ago was pruned.
    expect(keys).toHaveLength(3);
  });
});
