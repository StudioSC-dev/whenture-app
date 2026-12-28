import { QueryClient } from "@tanstack/react-query";

/** A failed load is tried this many more times, so three tries in all. */
export const LOAD_RETRIES = 2;

/** The wait before the second try, and before the third. */
export const FIRST_RETRY_DELAY_MS = 1_000;
export const SECOND_RETRY_DELAY_MS = 3_000;

/**
 * Whether a failed load may work when tried again: no usable answer (a network error, or the
 * client's own time limit) or a 5xx from a server that may still be waking up. The read errors
 * (`TripReadError`, `ApiRequestError`) carry the HTTP status, or null when no answer arrived. A 4xx
 * and any other error are final.
 */
export function isWorthRetrying(error: unknown): boolean {
  if (!(error instanceof Error) || !("status" in error)) return false;
  const { status } = error;
  return status === null || (typeof status === "number" && status >= 500 && status <= 599);
}

export const queryClient = new QueryClient({
  defaultOptions: {
    // A load that may work a moment later is tried again by itself; otherwise the route shows its
    // error state. Nothing refetches by itself (focus, reconnect), and a save is never sent again by
    // itself.
    queries: {
      retry: (failures, error) => failures < LOAD_RETRIES && isWorthRetrying(error),
      retryDelay: (failures) => (failures === 0 ? FIRST_RETRY_DELAY_MS : SECOND_RETRY_DELAY_MS),
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      staleTime: 0,
    },
    mutations: { retry: false },
  },
});
