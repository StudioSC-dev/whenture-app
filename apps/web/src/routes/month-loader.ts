import type { QueryClient } from "@tanstack/react-query";
import type { MonthPath, MonthQuery } from "@whenture/contracts";
import { type ApiClient, MissingBearerError } from "../api/client.ts";
import { ApiRequestError, fetchMonth, type MonthResponse } from "../api/month.ts";
import type { RouteErrorState } from "./RouteError.tsx";

export type MonthLoadResult =
  | { kind: "signed_out" }
  | { kind: "ok"; data: MonthResponse }
  | { kind: "error"; state: RouteErrorState };

/** A result tagged with the session (credential generation) that produced it. */
export type MonthLoad = MonthLoadResult & { session: number };

export interface MonthLoaderDeps {
  client: ApiClient;
  queryClient: QueryClient;
  getToken: () => string | null;
  getGeneration: () => number;
}

/**
 * The month route's loader: with no bearer it does nothing (the sign-in screen is showing);
 * otherwise it makes exactly one month request per run. It runs once per navigation and again
 * only when the route is invalidated (a new bearer); nothing refetches by itself.
 */
export async function loadMonth(
  deps: MonthLoaderDeps,
  path: MonthPath,
  query: MonthQuery,
): Promise<MonthLoad> {
  const session = deps.getGeneration();
  return { ...(await run(deps, path, query)), session };
}

async function run(
  deps: MonthLoaderDeps,
  path: MonthPath,
  query: MonthQuery,
): Promise<MonthLoadResult> {
  if (deps.getToken() === null) return { kind: "signed_out" };
  try {
    const data = await deps.queryClient.fetchQuery({
      queryKey: ["month", path.destinationId, query.month, query.origin, query.cabin],
      queryFn: ({ signal }) => fetchMonth(deps.client, { path, query }, signal),
      staleTime: 0,
      // An offline navigation still makes its one request and reaches the typed request error,
      // instead of pausing the loader until the network returns.
      networkMode: "always",
    });
    return { kind: "ok", data };
  } catch (error) {
    if (error instanceof MissingBearerError) return { kind: "signed_out" };
    if (error instanceof ApiRequestError) {
      if (error.status === 401) return { kind: "signed_out" };
      if (error.problemCode !== null)
        return { kind: "error", state: { kind: "problem", code: error.problemCode } };
    }
    return { kind: "error", state: { kind: "request_error" } };
  }
}
