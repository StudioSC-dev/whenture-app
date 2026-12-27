import type { QueryClient } from "@tanstack/react-query";
import { type ApiClient, MissingBearerError } from "../../api/client.ts";
import { ApiRequestError } from "../../api/month.ts";
import type { RouteErrorState } from "../RouteError.tsx";
import { fetchYear, type YearRequest, type YearResponse } from "./year-api.ts";

export type YearLoadResult =
  | { kind: "signed_out" }
  | { kind: "ok"; data: YearResponse }
  | { kind: "error"; state: RouteErrorState };

/** A result tagged with the session (credential generation) that produced it. */
export type YearLoad = YearLoadResult & { session: number };

export interface YearLoaderDeps {
  client: ApiClient;
  queryClient: QueryClient;
  getToken: () => string | null;
  getGeneration: () => number;
}

/** Counts loader runs, so every run has its own query. */
let runs = 0;

/**
 * The year route's loader, on the month loader's pattern: with no bearer it does nothing (the
 * sign-in screen is showing); otherwise it makes exactly one `GET /v1/year` per run. It runs once
 * per navigation and again only when the route is invalidated (a new bearer); nothing refetches by
 * itself.
 *
 * Each run has its own query key, so a run never joins a request an earlier, abandoned navigation
 * started. When the router abandons a run (`signal` aborts), its request is cancelled.
 */
export async function loadYear(
  deps: YearLoaderDeps,
  request: YearRequest,
  signal?: AbortSignal,
): Promise<YearLoad> {
  const session = deps.getGeneration();
  return { ...(await run(deps, request, signal)), session };
}

async function run(
  deps: YearLoaderDeps,
  request: YearRequest,
  signal: AbortSignal | undefined,
): Promise<YearLoadResult> {
  if (deps.getToken() === null) return { kind: "signed_out" };
  // An abandoned run makes no request; the router discards its result.
  if (signal?.aborted) return { kind: "error", state: { kind: "request_error" } };
  runs += 1;
  const queryKey = ["year", request.local, runs] as const;
  const cancel = () => {
    void deps.queryClient.cancelQueries({ queryKey, exact: true });
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const data = await deps.queryClient.fetchQuery({
      queryKey,
      queryFn: ({ signal: querySignal }) => fetchYear(deps.client, request, querySignal),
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
  } finally {
    // A later abort (the router releasing a finished run) must not touch any query.
    signal?.removeEventListener("abort", cancel);
  }
}
