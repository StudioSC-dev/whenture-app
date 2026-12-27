import type { SignInAttempt } from "@whenture/ports";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { SESSION_MAX_DAYS } from "./session.ts";

/*
 * The two cookies of a browser sign-in. `__Host-` makes the browser insist on `Secure`, `Path=/`
 * and no `Domain`, so another subdomain can neither read nor plant them.
 */

export const SESSION_COOKIE = "__Host-session";
export const ATTEMPT_COOKIE = "__Host-sign-in";

const DAY_S = 24 * 60 * 60;
const ATTEMPT_MAX_AGE_S = 600;
const ATTRIBUTES = { path: "/", secure: true, httpOnly: true, sameSite: "Lax" } as const;

/** The session value the browser sent. Never read from anywhere else. */
export const sessionCookie = (c: Context): string | undefined => getCookie(c, SESSION_COOKIE);

export function setSessionCookie(c: Context, value: string): void {
  setCookie(c, SESSION_COOKIE, value, { ...ATTRIBUTES, maxAge: SESSION_MAX_DAYS * DAY_S });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, ATTRIBUTES);
}

/** One sign-in on its way: what the callback is checked against, and where to go after it. */
export type Attempt = SignInAttempt & { returnTo: string };

const AttemptCookie = z.object({
  state: z.string().min(1),
  nonce: z.string().min(1),
  verifier: z.string().min(1),
  returnTo: z.string(),
});

/**
 * Holds only this browser's own values, so it is neither signed nor encrypted. base64url keeps it
 * well under the browser's 4 KB limit whatever the return path contains.
 */
export function setAttemptCookie(c: Context, attempt: Attempt): void {
  const value = Buffer.from(JSON.stringify(attempt)).toString("base64url");
  setCookie(c, ATTEMPT_COOKIE, value, { ...ATTRIBUTES, maxAge: ATTEMPT_MAX_AGE_S });
}

export function clearAttemptCookie(c: Context): void {
  deleteCookie(c, ATTEMPT_COOKIE, ATTRIBUTES);
}

/** The attempt the browser sent back, or undefined when there is none or it cannot be read. */
export function attemptCookie(c: Context): Attempt | undefined {
  const value = getCookie(c, ATTEMPT_COOKIE);
  if (value === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    return AttemptCookie.safeParse(parsed).data;
  } catch {
    return undefined;
  }
}
