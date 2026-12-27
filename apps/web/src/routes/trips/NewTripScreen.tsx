import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { NEW_TRIP_SLOT, sameValues, tripDraft } from "./draft-forms.ts";
import { uuidv7 } from "./ids.ts";
import { SaveBar } from "./SaveBar.tsx";
import { isLocked } from "./saving.ts";
import { TripFields, useTripForm } from "./TripFields.tsx";
import { useSessionKey } from "./Trips.tsx";
import {
  createTripBody,
  newCity,
  type TripValues,
  tooLong,
  tripErrors,
  tripSummary,
} from "./trip-form.ts";
import { tripListQuery, tripQuery, useLeaveMessage } from "./trip-queries.ts";
import { ScreenTitle } from "./ui.tsx";
import { RestoredNote, useDraft } from "./use-draft.tsx";
import { submitSave, useSaver } from "./use-saver.ts";

/** `/trips/new`: a title and the cities. The trip's dates are worked out from the cities. */
export function NewTripScreen() {
  const session = useSessionKey();
  const client = useQueryClient();
  const navigate = useNavigate();
  const leaveMessage = useLeaveMessage();
  const draft = useDraft(NEW_TRIP_SLOT, tripDraft);
  const [opened] = useState<TripValues>(
    () => draft.restored?.opened ?? { title: "", cities: [newCity(uuidv7())] },
  );
  const form = useTripForm(() => draft.restored?.values ?? opened);
  useEffect(
    () => draft.keep(opened, form.values, !sameValues(opened, form.values)),
    [draft, opened, form.values],
  );

  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => titleRef.current?.focus(), []);

  const saver = useSaver({
    draft,
    // A refused create left nothing to read. A saved one opens with its plan already read.
    reread: async (write, applied) => {
      if (!applied || write.kind !== "create") return true;
      await client.fetchQuery(tripQuery(session, write.body.id));
      return true;
    },
    onSaved: (write) => {
      if (write.kind !== "create") return;
      // The list would otherwise show for a moment without the new trip.
      client.removeQueries({ queryKey: tripListQuery(session).queryKey });
      leaveMessage(write.body.id, "Trip created");
      // Replaced, so Back goes to the list and not to a filled-in form.
      void navigate({ to: "/trips/$tripId", params: { tripId: write.body.id }, replace: true });
    },
  });

  const save = () => {
    const { values, zones } = form;
    const found = tripErrors(values, zones);
    form.show(found);
    if (found !== null) return;
    void saver.save(() => ({
      kind: "create",
      body: createTripBody(values, zones, () => uuidv7()),
    }));
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitSave(event.currentTarget, saver, save);
  };
  const toList = () => {
    draft.drop();
    void navigate({ to: "/" });
  };

  return (
    <main className="mx-auto flex w-full max-w-xl flex-col gap-4 pb-10">
      <ScreenTitle ref={titleRef}>New trip</ScreenTitle>
      <RestoredNote draft={draft} unanswered={saver.state.phase === "unknown"} />
      <form ref={form.ref} noValidate onSubmit={submit} className="flex flex-col gap-5">
        <TripFields
          form={form}
          locked={isLocked(saver.state)}
          summary={tripSummary(form.values.cities)}
          length={tooLong(form.values.cities)}
        />
        <SaveBar saver={saver} label="Create trip" onCancel={toList} onClose={toList} />
      </form>
    </main>
  );
}
