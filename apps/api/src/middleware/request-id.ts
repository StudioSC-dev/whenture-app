import type { MiddlewareHandler } from "hono";
import type { ApiEnv } from "../types.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

/** A UUID v7 (RFC 9562): 48-bit Unix milliseconds, version, variant, 74 random bits. */
export function uuidv7(ms: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let time = Math.max(0, Math.floor(ms));
  for (let i = 5; i >= 0; i--) {
    bytes[i] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Keeps a caller's `X-Request-Id` when it is a UUID, otherwise makes a UUID v7. Echoes it. */
export function requestId(now: () => Date): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const given = c.req.header("X-Request-Id")?.trim();
    const id = given && isUuid(given) ? given.toLowerCase() : uuidv7(now().getTime());
    c.set("requestId", id);
    await next();
    c.res.headers.set("X-Request-Id", id);
  };
}
