import { QueryClient } from "@tanstack/react-query";

export const queryClient = new QueryClient({
  defaultOptions: {
    // A failed request is reported once; the route shows its error state instead of retrying, and
    // nothing refetches by itself (focus, reconnect): one request per navigation.
    queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false, staleTime: 0 },
  },
});
