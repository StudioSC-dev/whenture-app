import { afterEach, describe, expect, it, vi } from "vitest";
import { createRateLimiter } from "../src/osm-shared/rate-limit.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("rate limiter", () => {
  it("measures each wait from the previous actual start, so overdue timers do not release together", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let clock = 0;
    const limiter = createRateLimiter(1000, () => clock);
    const starts: number[] = [];
    const run = () => limiter.wait().then(() => starts.push(clock));
    const all = Promise.all([run(), run(), run()]);
    await vi.advanceTimersByTimeAsync(0);
    // The loop stalls for 2.1 s, then every overdue timer is due at once.
    clock = 2100;
    await vi.advanceTimersByTimeAsync(1000);
    clock = 3100;
    await vi.advanceTimersByTimeAsync(1000);
    await all;
    expect(starts).toHaveLength(3);
    expect(starts[1] ?? 0).toBeGreaterThanOrEqual((starts[0] ?? 0) + 1000);
    expect(starts[2] ?? 0).toBeGreaterThanOrEqual((starts[1] ?? 0) + 1000);
  });
});
