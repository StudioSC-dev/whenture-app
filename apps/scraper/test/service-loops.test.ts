import { describe, expect, it } from "vitest";
import { serviceLoops } from "../src/commands/run.ts";
import { silentLogger } from "../src/log.ts";

describe("service loops", () => {
  it("claims nothing until a scheduler tick succeeds after failed first ticks", async () => {
    const controller = new AbortController();
    const events: string[] = [];
    let ticks = 0;
    await serviceLoops({
      signal: controller.signal,
      intervalMs: 1_000,
      sleep: async () => {
        // Bounded: stop after a few intervals.
        if (events.filter((e) => e === "sleep").length >= 5) controller.abort();
        events.push("sleep");
      },
      tick: async () => {
        ticks++;
        if (ticks <= 2) {
          events.push("tick failed");
          throw new Error("database unavailable");
        }
        events.push("tick ok");
      },
      afterTick: async () => {},
      runner: async () => {
        events.push("runner started");
      },
      log: silentLogger,
    });
    const started = events.indexOf("runner started");
    expect(started).toBeGreaterThan(events.indexOf("tick ok"));
    expect(events.slice(0, events.indexOf("tick ok"))).toEqual([
      "tick failed",
      "sleep",
      "tick failed",
      "sleep",
    ]);
    expect(events.filter((e) => e === "runner started")).toHaveLength(1);
  });

  it("never starts the runner while every tick fails, and still stops on the signal", async () => {
    const controller = new AbortController();
    let sleeps = 0;
    let runnerStarted = false;
    await serviceLoops({
      signal: controller.signal,
      intervalMs: 1_000,
      sleep: async () => {
        if (++sleeps >= 4) controller.abort();
      },
      tick: () => Promise.reject(new Error("database unavailable")),
      afterTick: async () => {},
      runner: async () => {
        runnerStarted = true;
      },
      log: silentLogger,
    });
    expect(sleeps).toBe(4);
    expect(runnerStarted).toBe(false);
  });

  it("starts the runner after a successful tick even if the health check after it fails", async () => {
    const controller = new AbortController();
    let runnerStarted = false;
    await serviceLoops({
      signal: controller.signal,
      intervalMs: 1_000,
      sleep: async () => {
        controller.abort();
      },
      tick: async () => {},
      afterTick: () => Promise.reject(new Error("health check failed")),
      runner: async () => {
        runnerStarted = true;
      },
      log: silentLogger,
    });
    expect(runnerStarted).toBe(true);
  });
});
