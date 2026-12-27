import type { QueryClient } from "@tanstack/react-query";
import type { TokenStore } from "./auth/token-store.ts";

/**
 * On any credential change the query cache is emptied, so a result fetched with one bearer is
 * never shown for another. A new bearer also reloads the current route (its loader was skipped or
 * rejected while signed out).
 */
export function wireSession(
  store: TokenStore,
  queryClient: QueryClient,
  router: { invalidate(): Promise<unknown> },
): () => void {
  let last = store.get();
  return store.subscribe(() => {
    const token = store.get();
    if (token === last) return;
    last = token;
    queryClient.clear();
    if (token !== null) void router.invalidate();
  });
}
