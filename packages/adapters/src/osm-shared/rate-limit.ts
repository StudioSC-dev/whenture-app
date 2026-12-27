import { PlacesError } from "@whenture/ports";

export interface RateLimiter {
  /**
   * Resolves when the caller may start one outbound request. When `signal` aborts first, the wait
   * rejects, its timer is cleared, and it takes no slot: the next caller is not delayed by it.
   */
  wait(signal?: AbortSignal): Promise<void>;
}

/**
 * Spaces request starts at least `intervalMs` apart on a monotonic clock. Callers queue in
 * order, and each wait is computed from the previous request's ACTUAL start, taken when the
 * queue releases it. A late timer therefore never lets the next request start early.
 */
export function createRateLimiter(
  intervalMs: number,
  now: () => number = () => performance.now(),
): RateLimiter {
  let lastStart = Number.NEGATIVE_INFINITY;
  let tail: Promise<void> = Promise.resolve();
  return {
    wait(signal) {
      if (signal?.aborted) return Promise.reject(new PlacesError("unavailable", "request aborted"));
      const turn = tail.then(async () => {
        // Aborted while queued: no delay, and `lastStart` stays where the last real start put it.
        if (signal?.aborted) throw new PlacesError("unavailable", "request aborted");
        const delay = lastStart + intervalMs - now();
        if (delay > 0) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer);
              reject(new PlacesError("unavailable", "request aborted"));
            };
            const timer = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            }, delay);
            signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        lastStart = now();
      });
      // A rejected turn must not break the chain for the callers behind it.
      tail = turn.catch(() => undefined);
      return turn;
    },
  };
}

/** A limiter that never waits. For tests that are not about the rate. */
export const unlimited: RateLimiter = { async wait() {} };
