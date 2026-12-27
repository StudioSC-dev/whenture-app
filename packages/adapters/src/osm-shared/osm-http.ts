import { PlacesError } from "@whenture/ports";
import { z } from "zod";
import type { RateLimiter } from "./rate-limit.ts";

/** Names the app only: no person, email, host or path. */
export const USER_AGENT = "whenture/0.1 (travel planner)";

export class OsmConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OsmConfigError";
  }
}

const configSchema = z.strictObject({
  baseUrl: z.url({ protocol: /^https?$/ }),
  cacheTtlMs: z.number().int().min(0),
});

export interface OsmConfig {
  /** Without a trailing slash. */
  readonly baseUrl: string;
  readonly cacheTtlMs: number;
}

/** Validates adapter config with zod; throws `OsmConfigError` before anything can fetch. */
export function parseOsmConfig(
  label: string,
  defaults: { baseUrl: string; cacheTtlMs: number },
  input: unknown,
): OsmConfig {
  const candidate =
    input === undefined
      ? defaults
      : typeof input === "object" && input !== null
        ? { ...defaults, ...input }
        : input;
  const parsed = configSchema.safeParse(candidate);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "config"}: ${i.message}`)
      .join("; ");
    throw new OsmConfigError(`Invalid ${label} configuration: ${detail}`);
  }
  return { baseUrl: parsed.data.baseUrl.replace(/\/+$/, ""), cacheTtlMs: parsed.data.cacheTtlMs };
}

export interface HttpDeps {
  readonly fetch: typeof fetch;
  readonly limiter: RateLimiter;
}

/** Throws the port's error once `signal` has aborted. Call it after every await before using a result. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new PlacesError("unavailable", "request aborted");
}

/**
 * `start()`, or a rejection as soon as `signal` aborts, even when the work ignores the signal.
 * The signal is checked before the work starts, so nothing starts once aborted, and the started
 * promise always has a handler, so its late rejection is never unhandled.
 */
async function abortable<T>(start: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return await start();
  throwIfAborted(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new PlacesError("unavailable", "request aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  try {
    const work = start();
    work.catch(() => undefined);
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * One rate-limited GET returning parsed JSON. Maps every failure to a `PlacesError`: 429 is
 * `rate_limited`, 400 is `bad_request`, anything else that is not a clean JSON 2xx is
 * `unavailable`. No vendor error or response body leaks out. `signal` goes to `fetch` and bounds
 * the body read; once it aborts the call rejects as `unavailable` and returns nothing.
 */
export async function getJson(deps: HttpDeps, url: string, signal?: AbortSignal): Promise<unknown> {
  await abortable(() => deps.limiter.wait(signal), signal);
  let response: Response;
  try {
    response = await abortable(
      () =>
        deps.fetch(url, {
          method: "GET",
          headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
          ...(signal === undefined ? {} : { signal }),
        }),
      signal,
    );
  } catch {
    throw new PlacesError("unavailable", "request failed");
  }
  throwIfAborted(signal);
  if (response.status === 429) throw new PlacesError("rate_limited");
  if (response.status === 400) throw new PlacesError("bad_request");
  if (!response.ok) throw new PlacesError("unavailable", `HTTP ${response.status}`);
  let body: unknown;
  try {
    body = await abortable(() => response.json(), signal);
  } catch {
    throw new PlacesError("unavailable", "malformed response body");
  }
  throwIfAborted(signal);
  return body;
}

const JAPANESE = /[぀-ヿ㐀-鿿]/;

/** Japanese and English names from OSM tags; the plain `name` counts as Japanese when it is. */
export function namesFromTags(
  tags: Readonly<Record<string, string>> | undefined,
  plainName: string | undefined,
): { nameJa?: string; nameEn?: string } {
  const ja = tags?.["name:ja"] ?? (plainName && JAPANESE.test(plainName) ? plainName : undefined);
  const en = tags?.["name:en"];
  return { ...(ja ? { nameJa: ja } : {}), ...(en ? { nameEn: en } : {}) };
}
