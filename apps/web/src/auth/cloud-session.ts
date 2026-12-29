import { FIRST_RETRY_DELAY_MS, LOAD_RETRIES, SECOND_RETRY_DELAY_MS } from "../query-client.ts";
import {
  cookieMarker,
  type SentRequest,
  type SessionAnswers,
  sessionAnswers,
} from "./cookie-session.ts";
import { type TokenStore, tokenStore } from "./token-store.ts";

/** How long the app waits for one answer about the session, its body included. */
export const ANSWER_LIMIT_MS = 30_000;

/** `unknown` is anything that is not a real answer: it never signs anybody in or out. */
export type Answer =
  | { kind: "signed-in"; userId: string }
  | { kind: "signed-out" }
  | { kind: "unknown" };

/** What the app shows while it opens; `ready` hands over to the routes. */
export type Opening = "opening" | "unreachable" | "ready";

export interface CloudSession {
  opening(): Opening;
  subscribe(listener: () => void): () => void;
  /** Asks who is signed in, for the first screen: `ready`, or `unreachable` when no try answered. */
  open(): Promise<void>;
  /**
   * Asks again, for example back at the front or when the trips screen opens. Only the newest
   * question counts: an older one that is overtaken gives the newest one's answer, unless its own
   * names the traveler who is signed in anyway.
   */
  check(): Promise<Answer>;
  /** Signs out on the server, then here. False when the server did not confirm. */
  signOut(): Promise<boolean>;
}

export interface CloudSessionDeps {
  tokens: TokenStore;
  answers: SessionAnswers;
  fetch: (path: string, init: RequestInit) => Promise<Response>;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The result of `ask`, or null when it fails or takes longer than the limit. */
async function withinLimit<T>(ask: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, ANSWER_LIMIT_MS);
  });
  try {
    return await Promise.race([ask(controller.signal), limit]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One try at asking who is signed in. Null when it got no answer at all: none within the limit, a
 * network error, or a 5xx from a server that may still be waking up. Those are worth asking again
 * for; anything else is final, `unknown` included.
 */
async function whoIsSignedIn(fetch: CloudSessionDeps["fetch"]): Promise<Answer | null> {
  return await withinLimit<Answer | null>(async (signal) => {
    const headers = { Accept: "application/json" };
    const res = await fetch("/v1/me", { headers, cache: "no-store", signal });
    if (res.status === 401) return { kind: "signed-out" };
    if (res.status >= 500 && res.status <= 599) return null;
    if (res.status !== 200) return { kind: "unknown" };
    // A connection lost while the body arrives is no answer; a body that is not JSON is one.
    const text = await res.text();
    let body: { userId?: unknown } | null;
    try {
      body = JSON.parse(text) as { userId?: unknown } | null;
    } catch {
      return { kind: "unknown" };
    }
    const userId = body?.userId;
    return typeof userId === "string" && UUID.test(userId)
      ? { kind: "signed-in", userId }
      : { kind: "unknown" };
  });
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createCloudSession(deps: CloudSessionDeps): CloudSession {
  const { tokens, answers, fetch } = deps;
  let opening: Opening = "opening";
  let newest = 0;
  let newestAnswer: Promise<Answer> = Promise.resolve({ kind: "unknown" });
  const listeners = new Set<() => void>();
  const show = (next: Opening) => {
    opening = next;
    for (const listener of listeners) listener();
  };

  /**
   * Waits for the answer to `sent` and applies it, if it still counts. Like a load, a try with no
   * answer is made again, up to `LOAD_RETRIES` more times, while this is still the newest question.
   * Every try counts as sent at `sent`, so an answer to one never beats anything sent after it.
   */
  async function settle(sent: SentRequest): Promise<Answer> {
    let answer = await whoIsSignedIn(fetch);
    for (let retry = 0; answer === null && retry < LOAD_RETRIES; retry++) {
      if (sent.at !== newest) break;
      await pause(retry === 0 ? FIRST_RETRY_DELAY_MS : SECOND_RETRY_DELAY_MS);
      if (sent.at !== newest) break;
      answer = await whoIsSignedIn(fetch);
    }
    if (sent.at !== newest) {
      const changesNothing =
        answer?.kind === "signed-in" && cookieMarker(answer.userId) === tokens.get();
      return changesNothing && answer ? answer : await newestAnswer;
    }
    if (answer === null) return { kind: "unknown" };
    if (answer.kind === "signed-in") {
      if (!answers.confirm(sent)) return { kind: "unknown" };
      tokens.set(cookieMarker(answer.userId));
    } else if (answer.kind === "signed-out" && answers.refuse(sent, tokens.get())) {
      tokens.clear();
    }
    return answer;
  }

  const session: CloudSession = {
    opening: () => opening,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async open() {
      show("opening");
      show((await session.check()).kind === "unknown" ? "unreachable" : "ready");
    },
    check() {
      const sent = answers.sent(tokens.get());
      newest = sent.at;
      newestAnswer = settle(sent);
      return newestAnswer;
    },
    async signOut() {
      const status = await withinLimit(async (signal) => {
        const init: RequestInit = { method: "POST", cache: "no-store", signal };
        return (await fetch("/v1/auth/sign-out", init)).status;
      });
      if (status !== 204) return false;
      answers.end();
      tokens.clear();
      return true;
    },
  };
  return session;
}

/** The app's one cloud session. The home build never opens it. */
export const cloudSession: CloudSession = /* @__PURE__ */ createCloudSession({
  tokens: tokenStore,
  answers: sessionAnswers,
  fetch: (path, init) => window.fetch(path, init),
});
