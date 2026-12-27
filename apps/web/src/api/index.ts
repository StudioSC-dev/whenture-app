import { tokenStore } from "../auth/token-store.ts";
import { queryClient } from "../query-client.ts";
import { createApiClient } from "./client.ts";

/** The app's one API client: same-origin `/v1`, proxied to the API by Vite in dev and preview. */
export const api = createApiClient({
  baseUrl: window.location.origin,
  getToken: () => tokenStore.get(),
  onUnauthorized: () => {
    tokenStore.clear();
    queryClient.clear();
  },
});
