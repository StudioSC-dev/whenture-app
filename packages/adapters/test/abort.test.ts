import { PlacesError } from "@whenture/ports";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NominatimPlaces } from "../src/nominatim/index.ts";
import { createRateLimiter, type RateLimiter } from "../src/osm-shared/rate-limit.ts";
import { fixture, jsonResponse } from "./osm-test-support.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("aborted OSM requests", () => {
  it("a signal that aborts after the limiter releases starts no fetch and leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const controller = new AbortController();
      // Releases the caller, then aborts before the caller resumes.
      const limiter: RateLimiter = {
        wait: () => {
          const released = Promise.resolve();
          queueMicrotask(() => controller.abort());
          return released;
        },
      };
      let fetches = 0;
      // Behaves like native fetch: an already aborted signal rejects at once.
      const fetchDouble = ((_url: string, init?: RequestInit) => {
        fetches += 1;
        return init?.signal?.aborted
          ? Promise.reject(new DOMException("aborted", "AbortError"))
          : Promise.resolve(jsonResponse(fixture("nominatim-senso-ji.json")));
      }) as unknown as typeof fetch;
      const places = new NominatimPlaces({ fetch: fetchDouble, rateLimiter: limiter });
      await expect(places.search("Senso-ji", undefined, controller.signal)).rejects.toBeInstanceOf(
        PlacesError,
      );
      // Let any stray rejection reach the process.
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetches).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("an aborted limiter wait takes no slot: followers start in order at the interval boundaries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let clock = 0;
    const limiter = createRateLimiter(1000, () => clock);
    const starts: string[] = [];
    await limiter.wait();
    const controller = new AbortController();
    const second = limiter.wait(controller.signal);
    second.catch(() => undefined);
    const third = limiter.wait().then(() => starts.push("third"));
    const fourth = limiter.wait().then(() => starts.push("fourth"));
    await vi.advanceTimersByTimeAsync(0);
    // The second is waiting on its timer.
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await expect(second).rejects.toBeInstanceOf(PlacesError);
    await vi.advanceTimersByTimeAsync(0);
    // Its timer is gone; only the third's remains.
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(starts).toEqual([]);
    clock = 1000;
    await vi.advanceTimersByTimeAsync(1);
    await third;
    expect(starts).toEqual(["third"]);
    await vi.advanceTimersByTimeAsync(999);
    expect(starts).toEqual(["third"]);
    clock = 2000;
    await vi.advanceTimersByTimeAsync(1);
    await fourth;
    expect(starts).toEqual(["third", "fourth"]);
  });
});
