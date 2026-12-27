import { useEffect, useState } from "react";
import { type DraftCheck, drafts, type FormDraft } from "./drafts.ts";
import { useTraveler } from "./Trips.tsx";

/**
 * The draft of a form that is opening: what an earlier visit left there, and the place for what is
 * typed now. Give it to `useSaver`, call `keep` in an effect on the values, and `drop` on Cancel,
 * Close and a save that changes nothing. A save drops it by itself.
 */
export function useDraft<Opened, Values>(
  slot: string,
  check: DraftCheck<Opened, Values>,
): FormDraft<Opened, Values> {
  const traveler = useTraveler();
  const [draft] = useState(() => drafts.open(traveler, slot, check));
  return draft;
}

/**
 * Says that a form opened with what was typed before. The text comes late, so it is announced.
 * `unanswered` explains the locked fields of a form whose buttons can be off the screen.
 */
export function RestoredNote({
  draft,
  unanswered = false,
}: {
  draft: Pick<FormDraft<unknown, unknown>, "restored">;
  unanswered?: boolean;
}) {
  const [said, setSaid] = useState(false);
  useEffect(() => setSaid(true), []);
  if (draft.restored === null) return null;
  return (
    <p role="status" className="min-h-6 text-ink-dim">
      {said ? "Restored what you typed" : null}
      {said && unanswered ? ". The last save got no answer, so decide at the bottom first." : null}
    </p>
  );
}
