import { readFileSync } from "node:fs";
import { join } from "node:path";

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8"));
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A fetch double that returns a fresh Response per call and records every request. */
export function fakeFetch(respond: (url: string) => Response | Promise<Response>) {
  const calls: { url: string; headers: Record<string, string>; at: number }[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      at: Date.now(),
    });
    return respond(String(input));
  };
  return Object.assign(fn as typeof fetch, { calls });
}

/** Gaps in ms between consecutive request starts. */
export function gaps(calls: readonly { at: number }[]): number[] {
  return calls.slice(1).map((c, i) => c.at - (calls[i]?.at ?? 0));
}
