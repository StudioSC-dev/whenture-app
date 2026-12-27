import { useId } from "react";
import { Button } from "react-aria-components";
import { dayDate } from "./labels.ts";
import type { StopPlace } from "./move-stop.ts";
import type { StopTask } from "./StopDialog.tsx";
import type { StopValues } from "./stop-form.ts";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, CARD } from "./ui.tsx";

export interface UnfinishedStop {
  slot: string;
  opened: StopTask;
  values: StopValues | StopPlace | null;
  /** A save was sent and its answer never arrived. */
  pending: boolean;
}

/** What the traveler was doing, for example "You were adding Lunch to Tue, Oct 5." */
function sentence({ opened, values }: UnfinishedStop): string {
  if (opened.kind === "move") return `You were moving ${opened.stop.title}.`;
  if (opened.kind === "edit") return `You were editing ${opened.stop.title}.`;
  const typed = values !== null && "title" in values ? values.title.trim() : "";
  const day = opened.date === null ? "No day yet" : dayDate(opened.date);
  return `You were adding ${typed === "" ? "a stop" : typed} to ${day}.`;
}

/** The stop and Move dialogs that a reload or an expired sign-in closed. */
export function UnfinishedStops({
  drafts,
  onContinue,
  onDiscard,
}: {
  drafts: readonly UnfinishedStop[];
  onContinue: (task: StopTask) => void;
  onDiscard: (slot: string) => void;
}) {
  return drafts.map((draft) => (
    <UnfinishedCard
      key={draft.slot}
      draft={draft}
      onContinue={() => onContinue(draft.opened)}
      onDiscard={() => onDiscard(draft.slot)}
    />
  ));
}

function UnfinishedCard({
  draft,
  onContinue,
  onDiscard,
}: {
  draft: UnfinishedStop;
  onContinue: () => void;
  onDiscard: () => void;
}) {
  const id = useId();
  return (
    <section aria-label="Not finished" className={`${CARD} flex flex-col gap-3 p-4`}>
      <div id={id}>
        <p className="font-semibold text-ink wrap-anywhere">{sentence(draft)}</p>
        {draft.pending ? (
          <p className="text-ink-dim">We can't tell if this was saved. Continue to check it.</p>
        ) : null}
      </div>
      <div className="flex gap-3">
        <Button aria-describedby={id} className={`${BUTTON_SECONDARY} flex-1`} onPress={onDiscard}>
          Discard
        </Button>
        <Button aria-describedby={id} className={`${BUTTON_PRIMARY} flex-1`} onPress={onContinue}>
          Continue
        </Button>
      </div>
    </section>
  );
}
