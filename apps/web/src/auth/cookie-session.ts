/*
 * The cloud build's session is a cookie this code cannot read. The token store then holds a marker
 * made from the user id: no secret, and different only for a different traveler, so the same
 * traveler coming back is no credential change.
 */

const MARKER = "cookie-session:";

export const cookieMarker = (userId: string): string => `${MARKER}${userId}`;

/** A pasted bearer never looks like one: a bearer token cannot hold a colon. */
export const isCookieMarker = (token: string | null): boolean => token?.startsWith(MARKER) ?? false;

/** The credential header for what the store holds: none with a cookie session. */
export function authHeaders(token: string): Record<string, string> {
  return isCookieMarker(token) ? {} : { Authorization: `Bearer ${token}` };
}

/** One API request as it was sent: with what, and when among the others. */
export interface SentRequest {
  readonly token: string | null;
  readonly at: number;
}

/**
 * Keeps an old answer about the session from beating a newer one. What counts is when a request
 * was sent, not when its answer arrives.
 */
export interface SessionAnswers {
  /** Notes a request as it is sent with `token`, which is what the store holds. */
  sent(token: string | null): SentRequest;
  /**
   * Whether a 401 to `sent` signs out, given what the store holds now. With a cookie session only
   * if that is still the marker it was sent with and nothing sent later has settled the matter. A
   * pasted bearer keeps its own rule: any 401 signs out.
   */
  refuse(sent: SentRequest, current: string | null): boolean;
  /** Whether a good `/v1/me` answer to `sent` counts. */
  confirm(sent: SentRequest): boolean;
  /** The server confirmed a sign-out: no answer to anything sent before now counts. */
  end(): void;
}

export function createSessionAnswers(): SessionAnswers {
  let clock = 0;
  /** When the request was sent whose answer last settled who is signed in. */
  let settled = 0;
  const settle = (sent: SentRequest): boolean => {
    if (sent.at <= settled) return false;
    settled = sent.at;
    return true;
  };
  return {
    sent: (token) => ({ token, at: ++clock }),
    refuse(sent, current) {
      if (!isCookieMarker(sent.token) && !isCookieMarker(current)) return true;
      return sent.token === current && settle(sent);
    },
    confirm: settle,
    end() {
      settled = ++clock;
    },
  };
}

/** The app's one order of answers, shared by everything that calls the API. */
export const sessionAnswers: SessionAnswers = /* @__PURE__ */ createSessionAnswers();
