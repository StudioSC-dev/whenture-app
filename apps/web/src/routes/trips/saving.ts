import { uuidv7 } from "./ids.ts";

/*
 * How every change is saved, whatever the form: one tap sends one request, and nothing is ever sent
 * again by itself. There are no optimistic updates: the plan is read again before a form closes, so
 * there is nothing to roll back.
 *
 * A request and its `Idempotency-Key` are made once, when the traveler taps Save. "Try again" sends
 * that same request with that same key, so the API applies it at most once. A refused request was
 * not applied, so the next Save is a new request with a new key.
 *
 * A form that keeps drafts gets each request stored before it is sent (`remember`), and starts locked
 * when it opens with one that never got an answer (`restored`).
 *
 * This file has no React and no fetch; `use-saver.ts` connects both. To save something new, add its
 * request to the `send` function and use the same `Saver`.
 */

/** Give up waiting for an answer after this long. The hosted app may have to wake up first. */
export const SEND_TIMEOUT_MS = 30_000;

/**
 * The API forgets a key 24 hours after it was used, and would then apply the request again over
 * newer changes. "Try again" stops an hour earlier.
 */
export const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

/** How often an open form checks that time. */
export const RETRY_CHECK_MS = 60_000;

/** One tap on Save: plain data, so it can be stored and sent again exactly as it was. */
export interface PendingSave<Request> {
  key: string;
  request: Request;
  /** When it was first sent, in Unix milliseconds. */
  firstSentAt: number;
}

export type SaveState<Request> =
  /** Nothing has been sent, or nothing is waiting. */
  | { phase: "editing" }
  /** Save was tapped with no connection. Nothing was sent. */
  | { phase: "offline" }
  | { phase: "saving" }
  /** Nothing was applied. `fresh` is false until the plan has been read again. */
  | { phase: "refused"; code: string | null; fresh: boolean; refreshing: boolean }
  /**
   * No answer that tells us. It may have been applied, so the form stays locked. `retry` says whether
   * sending the same request again is still safe.
   */
  | { phase: "unknown"; pending: PendingSave<Request>; offline: boolean; retry: boolean }
  | { phase: "signed_out" }
  | { phase: "saved" };

export type Outcome = "saved" | "refused" | "unknown" | "signed_out";

/** Sorts an answer. Null means no usable answer arrived. */
export function outcomeOf(status: number | null): Outcome {
  if (status === null) return "unknown";
  if (status >= 200 && status < 300) return "saved";
  if (status === 401) return "signed_out";
  if (status === 408 || status === 429) return "unknown";
  return status >= 400 && status < 500 ? "refused" : "unknown";
}

/** A form can be typed in unless a request is on its way or may have been applied. */
export function isLocked(state: SaveState<unknown>): boolean {
  return state.phase !== "editing" && state.phase !== "offline" && state.phase !== "refused";
}

export interface SaverOptions<Request> {
  /** Sends the request once. */
  send: (
    request: Request,
    key: string,
    signal: AbortSignal,
  ) => Promise<{ status: number | null; code: string | null }>;
  /**
   * Reads the plan again after a save or a refusal. Answers false when it could not be read.
   * `applied` says which of the two it was.
   */
  reread: (request: Request, applied: boolean) => Promise<boolean>;
  /** The change was saved. `fresh` is false when the plan could not be read again. */
  onSaved: (request: Request, fresh: boolean) => void;
  onChange: (state: SaveState<Request>) => void;
  /** A request an earlier visit to this form sent, without an answer. It may have been applied. */
  restored?: PendingSave<Request> | null;
  /** Called before every send, and with null once it is certain that nothing was applied. */
  remember?: (pending: PendingSave<Request> | null) => void;
  /** Called as soon as the change is known to be saved, before the plan is read again. */
  forget?: () => void;
  online: () => boolean;
  /** The phone's clock, in Unix milliseconds. It can be changed while a form waits. */
  now: () => number;
  /** Milliseconds that only ever grow, but can stop while the phone sleeps. */
  uptime: () => number;
  timeoutMs: number;
}

export interface Saver<Request> {
  /** The state a form opens in: editing, or locked by a restored request. */
  initial: SaveState<Request>;
  /** Sends a new request. `build` runs once, only when something will really be sent. */
  save: (build: () => Request) => Promise<void>;
  /** Sends the same request again. Only after an unknown result, and only for 23 hours. */
  tryAgain: () => Promise<void>;
  /** Reads the plan again after a refusal whose own read failed. Sends no write. */
  refresh: () => Promise<void>;
  /** Takes "try again" away once it is too late. Call it now and then while `retry` is true. */
  checkTime: () => void;
}

export function createSaver<Request>(options: SaverOptions<Request>): Saver<Request> {
  const restored = options.restored ?? null;
  let lastRequest: Request | null = null;
  let firstSentUptime = 0;
  if (restored !== null) {
    // The other clock started again with the page, so only the phone's clock tells the time that has
    // passed. A clock that says the request is still to be sent can't, so it counts as too late.
    const passed = options.now() - restored.firstSentAt;
    firstSentUptime = passed < 0 ? Number.NEGATIVE_INFINITY : options.uptime() - passed;
  }
  const show = (next: SaveState<Request>) => {
    state = next;
    options.onChange(next);
  };

  /** Neither clock alone can be trusted, so the one that says more time has passed counts. */
  const canTryAgain = ({ firstSentAt }: PendingSave<Request>) =>
    Math.max(options.now() - firstSentAt, options.uptime() - firstSentUptime) < RETRY_WINDOW_MS;

  const initial: SaveState<Request> =
    restored === null
      ? { phase: "editing" }
      : { phase: "unknown", pending: restored, offline: false, retry: canTryAgain(restored) };
  let state: SaveState<Request> = initial;

  const reread = async (request: Request, applied: boolean): Promise<boolean> => {
    try {
      return await options.reread(request, applied);
    } catch {
      return false;
    }
  };

  /** One send, given up on (and aborted) after the limit. */
  const sendOnce = async (pending: PendingSave<Request>) => {
    const none = { status: null, code: null };
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLate = new Promise<typeof none>((resolve) => {
      timer = setTimeout(() => {
        resolve(none);
        abort.abort();
      }, options.timeoutMs);
    });
    try {
      const sent = options.send(pending.request, pending.key, abort.signal);
      return await Promise.race([sent, tooLate]);
    } catch {
      return none;
    } finally {
      clearTimeout(timer);
    }
  };

  /** `first` is false for a request that may have been applied already. */
  const attempt = async (pending: PendingSave<Request>, first: boolean) => {
    lastRequest = pending.request;
    options.remember?.(pending);
    show({ phase: "saving" });
    const { status, code } = await sendOnce(pending);
    const outcome = outcomeOf(status);
    if (outcome === "saved") {
      options.forget?.();
      const fresh = await reread(pending.request, true);
      show({ phase: "saved" });
      options.onSaved(pending.request, fresh);
    } else if (outcome === "refused") {
      options.remember?.(null);
      const fresh = await reread(pending.request, false);
      show({ phase: "refused", code, fresh, refreshing: false });
    } else if (outcome === "unknown") {
      show({ phase: "unknown", pending, offline: false, retry: canTryAgain(pending) });
    } else {
      if (first) options.remember?.(null);
      show({ phase: "signed_out" });
    }
  };

  return {
    initial,
    async save(build) {
      if (isLocked(state)) return;
      // After a refusal the next request must be worked out from the latest plan.
      if (state.phase === "refused" && !state.fresh) return;
      if (!options.online()) {
        show({ phase: "offline" });
        return;
      }
      const firstSentAt = options.now();
      firstSentUptime = options.uptime();
      await attempt({ key: uuidv7(firstSentAt), request: build(), firstSentAt }, true);
    },
    async tryAgain() {
      if (state.phase !== "unknown") return;
      const { pending } = state;
      if (!canTryAgain(pending)) {
        show({ phase: "unknown", pending, offline: false, retry: false });
        return;
      }
      if (!options.online()) {
        show({ phase: "unknown", pending, offline: true, retry: true });
        return;
      }
      await attempt(pending, false);
    },
    async refresh() {
      if (state.phase !== "refused" || state.fresh || state.refreshing || lastRequest === null) {
        return;
      }
      const { code } = state;
      show({ phase: "refused", code, fresh: false, refreshing: true });
      const fresh = await reread(lastRequest, false);
      show({ phase: "refused", code, fresh, refreshing: false });
    },
    checkTime() {
      if (state.phase === "unknown" && state.retry && !canTryAgain(state.pending)) {
        show({ ...state, offline: false, retry: false });
      }
    },
  };
}
