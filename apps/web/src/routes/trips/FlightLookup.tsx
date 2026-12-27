import { useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "react-aria-components";
import {
  ASK_FIRST,
  BUSY,
  failedText,
  filledText,
  type Leg,
  type LookupOutcome,
  type LookupSource,
  legText,
  lookupRequest,
  runLookup,
} from "./flight-lookup.ts";
import { BUTTON_QUIET, BUTTON_SECONDARY, FOCUS_RING } from "./ui.tsx";

/*
 * The "Look up flight" button of one flight on the form, and what it shows: the lookup running, the
 * lines after a fill, the choice of legs, or a message at the flight number field. None of it is
 * kept in the draft: after a reload no lookup is running.
 */

export type LookupState =
  | { kind: "idle" }
  | { kind: "running"; sent: string }
  | ({ kind: "filled"; text: string; busy: boolean } & LookupSource)
  | ({ kind: "choice"; legs: Leg[]; busy: boolean } & LookupSource)
  | { kind: "failed"; message: string; busy: boolean };

export interface FlightLookup {
  state: LookupState;
  /** The tap. Does nothing while a lookup of this part runs. */
  start: () => void;
  /** A row of the choice, or null for "None of these". */
  choose: (leg: Leg | null) => void;
  /** The number or the departure date changed: the lookup, its choice and its message go. */
  drop: () => void;
}

interface Options {
  number: string;
  date: string;
  /** While the form is locked a lookup is dropped. */
  isDisabled: boolean;
  /** Applies a leg to the part as it is when called. */
  onFill: (leg: Leg) => void;
  /** Reads a sentence in the part's live region. */
  onSaid: (text: string) => void;
}

/** The app's client, loaded on the first tap. */
const loadClient = () => import("../../api/index.ts").then(({ api }) => api);

/** One flight's lookup. A lookup that was dropped sends nothing more and its answer is ignored. */
export function useFlightLookup({
  number,
  date,
  isDisabled,
  onFill,
  onSaid,
}: Options): FlightLookup {
  const [state, setState] = useState<LookupState>({ kind: "idle" });
  /** The state as last rendered, for the drops that run outside a render. */
  const current = useRef(state);
  current.current = state;
  /** The running lookup's own handle; replaced or emptied when it is dropped. */
  const running = useRef<AbortController | null>(null);
  const latest = useRef({ onFill, onSaid });
  latest.current = { onFill, onSaid };

  const show = (next: LookupState, said: string) => {
    setState(next);
    latest.current.onSaid(said);
  };
  const fill = (leg: Leg, source: LookupSource, busy: boolean) => {
    latest.current.onFill(leg);
    show({ kind: "filled", text: filledText(leg), busy, ...source }, filledText(leg));
  };
  const answered = (outcome: LookupOutcome) => {
    if (outcome.kind === "failed") {
      const { message, busy } = failedText(outcome.reason, outcome.busyToday);
      show({ kind: "failed", message, busy }, message);
      return;
    }
    const source = { attribution: outcome.attribution, attributionUrl: outcome.attributionUrl };
    const [only, ...more] = outcome.legs;
    if (only !== undefined && more.length === 0) {
      fill(only, source, outcome.busyToday);
      return;
    }
    show(
      { kind: "choice", legs: outcome.legs, busy: outcome.busyToday, ...source },
      `Which flight? ${outcome.legs.length} flights found.`,
    );
  };

  const stop = () => {
    running.current?.abort();
    running.current = null;
  };
  const start = () => {
    if (running.current !== null) return;
    const request = lookupRequest(number, date);
    if (request === null) {
      show({ kind: "failed", message: ASK_FIRST, busy: false }, ASK_FIRST);
      return;
    }
    const mine = new AbortController();
    running.current = mine;
    show({ kind: "running", sent: request.flightNumber }, `Looking up ${request.flightNumber}`);
    // The app's client is read when it is needed, so a page that only renders the form needs none.
    // The 30 seconds count from here, its loading included.
    void runLookup(loadClient, request, mine.signal).then((outcome) => {
      if (outcome === null || running.current !== mine) return;
      running.current = null;
      answered(outcome);
    });
  };
  /**
   * The lookup goes, with its choice, and its message too when `message` says so. What goes leaves
   * the live region, so the same lookup started again is read again; a line that stays keeps it.
   */
  const dropped = (message: boolean) => {
    stop();
    const now = current.current;
    if (now.kind === "running" || now.kind === "choice" || (message && now.kind === "failed")) {
      show({ kind: "idle" }, "");
    }
  };

  // Save locks the form: a running lookup and an open choice go, before any answer can land.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the lock's change drops the lookup
  useLayoutEffect(() => {
    if (isDisabled) dropped(false);
  }, [isDisabled]);
  // The part is removed or the form closes: nothing sent or answered gets past it.
  useLayoutEffect(
    () => () => {
      running.current?.abort();
      running.current = null;
    },
    [],
  );

  return {
    state,
    start,
    choose: (leg) => {
      if (state.kind !== "choice") return;
      if (leg === null) {
        dropped(false);
        return;
      }
      const { attribution, attributionUrl, busy } = state;
      fill(leg, { attribution, attributionUrl }, busy);
    },
    drop: () => dropped(true),
  };
}

/** The message at the flight number field, when there is one. `id` ties it to the field. */
export function LookupMessage({ lookup, id }: { lookup: FlightLookup; id: string }) {
  const { state } = lookup;
  if (state.kind !== "failed") return null;
  return (
    <div id={id} data-lookup-message className="-mt-2 rounded-xl bg-warn-tint p-3 text-warn">
      <p>{state.message}</p>
      {state.busy ? <p className="mt-1 text-sm">{BUSY}</p> : null}
    </div>
  );
}

/** The button, and what the lookup shows under it. */
export function LookupPanel({ lookup, isDisabled }: { lookup: FlightLookup; isDisabled: boolean }) {
  const { state } = lookup;
  const button = useRef<HTMLButtonElement>(null);
  const question = useId();
  const chosen = (leg: Leg | null) => {
    lookup.choose(leg);
    // The rows go, so focus goes back to the button they came from.
    button.current?.focus({ preventScroll: true });
  };
  return (
    <div data-lookup className="flex min-w-0 flex-col">
      <Button
        ref={button}
        isDisabled={isDisabled}
        className={`${BUTTON_QUIET} -my-2`}
        onPress={lookup.start}
      >
        Look up flight
      </Button>
      {state.kind === "running" ? (
        <p className="mt-3 text-ink-soft">Looking up {state.sent}</p>
      ) : null}
      {state.kind === "filled" ? (
        <div className="mt-3 flex flex-col">
          <p className="font-semibold text-ink">{state.text}</p>
          <Source attribution={state.attribution} attributionUrl={state.attributionUrl} />
          {state.busy ? <p className="text-sm text-ink-soft">{BUSY}</p> : null}
        </div>
      ) : null}
      {state.kind === "choice" ? (
        // biome-ignore lint/a11y/useSemanticElements: a legend can't sit in a flex layout
        <div role="group" aria-labelledby={question} className="mt-3 flex min-w-0 flex-col gap-2">
          <p id={question} className="font-semibold text-ink">
            Which flight?
          </p>
          {state.legs.map((leg, index) => (
            <Button
              // The legs of one answer never change order.
              // biome-ignore lint/suspicious/noArrayIndexKey: two legs can read the same
              key={index}
              data-leg
              isDisabled={isDisabled}
              className={`${BUTTON_SECONDARY} justify-start text-left`}
              onPress={() => chosen(leg)}
            >
              {legText(leg)}
            </Button>
          ))}
          <Button isDisabled={isDisabled} className={BUTTON_QUIET} onPress={() => chosen(null)}>
            None of these
          </Button>
          <div className="-mt-2 flex flex-col">
            <Source attribution={state.attribution} attributionUrl={state.attributionUrl} />
            {state.busy ? <p className="text-sm text-ink-soft">{BUSY}</p> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** The source's line as the server sent it: a link when it sent an address, else plain text. */
function Source({ attribution, attributionUrl }: LookupSource) {
  if (attributionUrl === null) {
    return <p className="text-sm text-ink-soft">{attribution}</p>;
  }
  return (
    <a
      href={attributionUrl}
      target="_blank"
      rel="noopener noreferrer"
      className={`inline-flex min-h-11 min-w-11 items-center self-start text-sm text-ink-soft underline underline-offset-4 ${FOCUS_RING}`}
    >
      {attribution}
    </a>
  );
}
