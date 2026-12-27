import { useEffect, useRef, useState } from "react";
import { api } from "../../api/index.ts";
import { sendTripWrite, type TripWrite } from "../../api/trips.ts";
import type { FormDraft } from "./drafts.ts";
import {
  createSaver,
  RETRY_CHECK_MS,
  type Saver,
  type SaverOptions,
  type SaveState,
  SEND_TIMEOUT_MS,
} from "./saving.ts";

/** A form's saving: its state and the three things a traveler can do. See `saving.ts`. */
export interface TripSaver extends Saver<TripWrite> {
  state: SaveState<TripWrite>;
}

/**
 * Saves trip changes for one form. `reread` reads the plan again; `onSaved` closes the form. Once the
 * form is gone, a late answer changes nothing on screen. With a `draft`, a request is stored before it
 * is sent and the form opens locked when one was left without an answer; a late answer still counts
 * there. `timeoutMs` is for a request that takes longer than most.
 */
export function useSaver({
  draft,
  ...callbacks
}: Pick<SaverOptions<TripWrite>, "reread" | "onSaved"> & {
  draft?: Pick<FormDraft<unknown, unknown>, "pending" | "remember" | "applied">;
  timeoutMs?: number;
}): TripSaver {
  const latest = useRef(callbacks);
  latest.current = callbacks;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const [saver] = useState(() =>
    createSaver<TripWrite>({
      send: (write, key, signal) => sendTripWrite(api, write, key, signal),
      reread: async (write, applied) =>
        mounted.current ? latest.current.reread(write, applied) : false,
      onSaved: (write, fresh) => {
        if (mounted.current) latest.current.onSaved(write, fresh);
      },
      onChange: (next) => {
        if (mounted.current) setState(next);
      },
      ...(draft === undefined
        ? {}
        : { restored: draft.pending(), remember: draft.remember, forget: draft.applied }),
      online: () => navigator.onLine,
      now: Date.now,
      uptime: () => performance.now(),
      timeoutMs: callbacks.timeoutMs ?? SEND_TIMEOUT_MS,
    }),
  );

  const [state, setState] = useState(saver.initial);

  const waiting = state.phase === "unknown" && state.retry;
  useEffect(() => {
    if (!waiting) return;
    const check = setInterval(saver.checkTime, RETRY_CHECK_MS);
    return () => clearInterval(check);
  }, [waiting, saver]);
  return { ...saver, state };
}

/**
 * What a form's main button does now: save, or after an unknown result send the same request again,
 * or after a refusal read the plan again. Call it when the form is submitted. Focus goes to the
 * button first, because the fields lock and a locked field can't keep it.
 */
export function submitSave(form: HTMLFormElement, saver: TripSaver, save: () => void): void {
  form.querySelector<HTMLElement>('button[type="submit"]')?.focus();
  const { state } = saver;
  if (state.phase === "unknown") void saver.tryAgain();
  else if (state.phase === "refused" && !state.fresh) void saver.refresh();
  else save();
}
