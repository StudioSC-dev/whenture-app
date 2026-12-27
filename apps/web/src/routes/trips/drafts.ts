import { CreateTripRequest, TripChangesRequest } from "@whenture/contracts";
import type { TripWrite } from "../../api/trips.ts";
import type { PendingSave } from "./saving.ts";

/*
 * What was typed in a form and not saved yet, so a reload or an expired sign-in loses nothing. It is
 * kept in this tab's session storage, which the browser empties with the tab, and nowhere else. This
 * is the only file that uses session storage; the theme's one local storage key is in `src/shell/theme.ts`.
 *
 * Everything kept belongs to one traveler, the one `/v1/me` confirmed. Nobody else's is ever handed
 * out. A form works the same with a storage that is blocked, full or unreadable: it only keeps
 * nothing.
 *
 * A form opens its draft by a name of its own (a "slot"), calls `keep` when something is typed and
 * `drop` when the traveler leaves it on purpose. The saver does the rest; see `use-draft.ts`.
 */

const STORAGE_KEY = "whenture.drafts";
/** Goes up when what is kept changes its shape. Anything older is dropped. */
const VERSION = 1;

type Pending = PendingSave<TripWrite>;

/** One form's draft as it is stored. */
interface Kept {
  opened: unknown;
  values: unknown;
  pending: Pending | null;
}

interface Stored {
  version: typeof VERSION;
  userId: string;
  forms: Record<string, Kept>;
}

/**
 * Checks what was stored for one kind of form in `slot`. Null for anything that form can't show,
 * and for a request that form would not have sent.
 */
export type DraftCheck<Opened, Values> = (
  opened: unknown,
  values: unknown,
  request: TripWrite | null,
  slot: string,
) => { opened: Opened; values: Values } | null;

/** One open form's draft. */
export interface FormDraft<Opened, Values> {
  /** What an earlier visit left: the values that form opened with, and what was typed. */
  readonly restored: { opened: Opened; values: Values } | null;
  /** The request that has no answer yet. */
  pending(): Pending | null;
  /** Call it whenever something is typed. With nothing `changed` and nothing sent, none is kept. */
  keep(opened: Opened, values: Values, changed: boolean): void;
  /** For the saver: the request about to be sent, or null once it is known that it wasn't applied. */
  remember(pending: Pending | null): void;
  /** For the saver: that request was applied, so nothing is left to keep. */
  applied(): void;
  /** The traveler left the form, so nothing is left to keep. */
  drop(): void;
}

export interface Drafts {
  /** The draft in `slot`, for the form that is opening. `userId` is null when nobody is confirmed. */
  open<Opened, Values>(
    userId: string | null,
    slot: string,
    check: DraftCheck<Opened, Values>,
  ): FormDraft<Opened, Values>;
  /** Every draft whose slot starts with `prefix`, oldest first. */
  list<Opened, Values>(
    userId: string | null,
    prefix: string,
    check: DraftCheck<Opened, Values>,
  ): { slot: string; opened: Opened; values: Values; pending: boolean }[];
  discard(userId: string | null, slot: string): void;
  /** Deletes what any other traveler left in this tab. */
  keepOnly(userId: string | null): void;
  /** Deletes everything, after a confirmed sign-out. */
  forgetAll(): void;
  /** Changes when a draft appears or goes, or its request gets an answer. Not while typing. */
  version(): number;
  subscribe(listener: () => void): () => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isPending(value: unknown): value is Pending {
  if (!isRecord(value) || typeof value.key !== "string") return false;
  if (typeof value.firstSentAt !== "number" || !isRecord(value.request)) return false;
  const { kind, tripId, body } = value.request;
  // Checked only: what is sent again is exactly what was stored.
  return kind === "create"
    ? CreateTripRequest.safeParse(body).success
    : kind === "changes" &&
        typeof tripId === "string" &&
        TripChangesRequest.safeParse(body).success;
}

/** `storage` is a function because only looking at a blocked storage already throws. */
export function createDrafts(storage: () => Storage): Drafts {
  let version = 0;
  const listeners = new Set<() => void>();
  const changed = () => {
    version++;
    for (const listener of listeners) listener();
  };

  const raw = (): string | null => {
    try {
      return storage().getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  };
  const remove = () => {
    try {
      storage().removeItem(STORAGE_KEY);
    } catch {
      // Blocked, so there is nothing in it.
    }
  };
  const load = (userId: string | null): Stored["forms"] => {
    if (userId === null) return {};
    try {
      const stored: unknown = JSON.parse(raw() ?? "null");
      if (!isRecord(stored) || stored.version !== VERSION || stored.userId !== userId) return {};
      return isRecord(stored.forms) ? (stored.forms as Stored["forms"]) : {};
    } catch {
      return {};
    }
  };
  const store = (userId: string, forms: Stored["forms"]) => {
    if (Object.keys(forms).length === 0) {
      remove();
      return;
    }
    try {
      const stored: Stored = { version: VERSION, userId, forms };
      storage().setItem(STORAGE_KEY, JSON.stringify(stored));
    } catch {
      // An old draft is worse than none: it could offer to save again what was already sent.
      remove();
    }
  };

  const checked = <Opened, Values>(
    kept: unknown,
    check: DraftCheck<Opened, Values>,
    slot: string,
  ) => {
    if (!isRecord(kept) || (kept.pending !== null && !isPending(kept.pending))) return null;
    const found = check(kept.opened, kept.values, kept.pending?.request ?? null, slot);
    return found === null ? null : { ...found, pending: kept.pending };
  };

  const discard = (userId: string | null, slot: string) => {
    if (userId === null) return;
    const { [slot]: gone, ...rest } = load(userId);
    if (gone === undefined) return;
    store(userId, rest);
    changed();
  };

  return {
    open(userId, slot, check) {
      const found = checked(load(userId)[slot], check, slot);
      let current: Kept | null = found;
      let typed = found !== null;
      let dropped = false;

      const write = () => {
        if (userId === null || current === null) return;
        if (!typed && current.pending === null) {
          discard(userId, slot);
          return;
        }
        const forms = load(userId);
        const before = forms[slot];
        store(userId, { ...forms, [slot]: current });
        if (!before?.pending !== !current.pending || before === undefined) changed();
      };
      /**
       * Whether what is stored still waits for our answer. One can arrive after the form was left,
       * and then it must not touch a newer draft, or bring back what a sign-out deleted.
       */
      const isWaiting = () => {
        const key = current?.pending?.key;
        return key !== undefined && load(userId)[slot]?.pending?.key === key;
      };
      return {
        restored: found === null ? null : { opened: found.opened, values: found.values },
        pending: () => current?.pending ?? null,
        keep(opened, values, isChanged) {
          if (dropped) return;
          typed = isChanged;
          current = { opened, values, pending: current?.pending ?? null };
          write();
        },
        remember(pending) {
          if (dropped || current === null) return;
          const stillOurs = pending !== null || isWaiting();
          current = { ...current, pending };
          if (stillOurs) write();
        },
        applied() {
          dropped = true;
          if (isWaiting()) discard(userId, slot);
        },
        drop() {
          dropped = true;
          discard(userId, slot);
        },
      };
    },
    list(userId, prefix, check) {
      return Object.entries(load(userId)).flatMap(([slot, kept]) => {
        const found = slot.startsWith(prefix) ? checked(kept, check, slot) : null;
        return found === null ? [] : [{ slot, ...found, pending: found.pending !== null }];
      });
    },
    discard,
    keepOnly(userId) {
      if (raw() === null || Object.keys(load(userId)).length > 0) return;
      remove();
      changed();
    },
    forgetAll() {
      remove();
      changed();
    },
    version: () => version,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The app's one set of drafts. */
export const drafts: Drafts = /* @__PURE__ */ createDrafts(() => window.sessionStorage);
