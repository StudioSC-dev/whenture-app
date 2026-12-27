import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Button, Heading } from "react-aria-components";
import type { Itinerary } from "../../api/trips.ts";
import { canEditTrip, type Stop } from "./days.ts";
import { editTripSlot, sameValues, tripDraft } from "./draft-forms.ts";
import { uuidv7 } from "./ids.ts";
import { dayDate, stopTime } from "./labels.ts";
import { SaveBar } from "./SaveBar.tsx";
import { Sheet } from "./Sheet.tsx";
import { isLocked } from "./saving.ts";
import { TripFields, useTripForm } from "./TripFields.tsx";
import { TripMissing } from "./TripScreen.tsx";
import { useSessionKey } from "./Trips.tsx";
import { editErrors, editSummary, followPlan, tripEdit, tripValues } from "./trip-edit.ts";
import { type TripValues, tripErrors } from "./trip-form.ts";
import { isTripMissing, tripListQuery, useLeaveMessage, useTrip } from "./trip-queries.ts";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, Problem, ScreenTitle } from "./ui.tsx";
import { RestoredNote, useDraft } from "./use-draft.tsx";
import { submitSave, type TripSaver, useSaver } from "./use-saver.ts";
import { dayZone } from "./zones.ts";

/** `/trips/$tripId/edit`: the title and cities of a saved trip. */
export function EditTripScreen({ tripId }: { tripId: string }) {
  const { trip, reread, catchUp } = useTrip(useSessionKey(), tripId, false);
  let content: ReactNode;
  if (isTripMissing(trip.error)) content = <TripMissing />;
  else if (trip.data !== undefined) {
    content = <EditTripForm plan={trip.data} reread={reread} catchUp={catchUp} />;
  } else if (trip.isPending) content = <p className="text-ink-dim">Loading your trip</p>;
  else {
    content = (
      <Problem
        title="Something went wrong"
        action={
          <Button className={BUTTON_SECONDARY} onPress={() => void trip.refetch()}>
            Try again
          </Button>
        }
      >
        {navigator.onLine
          ? "Your trip could not be loaded."
          : "You're offline, so your trip could not be loaded."}
      </Problem>
    );
  }
  return <main className="mx-auto flex w-full max-w-xl flex-col gap-4 pb-10">{content}</main>;
}

/** Goes to the trip: back to the day it was left on, or to its first day if this page came first. */
function useLeaveToTrip(tripId: string): () => void {
  const { history } = useRouter();
  const navigate = useNavigate();
  return () => {
    // Only the trip's own screen links here, so it is the page before this one.
    if (history.canGoBack()) history.back();
    else void navigate({ to: "/trips/$tripId", params: { tripId }, replace: true });
  };
}

interface EditTripFormProps {
  plan: Itinerary;
  reread: () => Promise<boolean>;
  catchUp: () => void;
}

function EditTripForm({ plan, reread, catchUp }: EditTripFormProps) {
  const tripId = plan.trip.id;
  const session = useSessionKey();
  const client = useQueryClient();
  const leaveMessage = useLeaveMessage();
  const leave = useLeaveToTrip(tripId);
  const draft = useDraft(editTripSlot(tripId), tripDraft);
  const form = useTripForm(() => draft.restored?.values ?? tripValues(plan));
  const { values, zones } = form;

  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => titleRef.current?.focus(), []);

  const saver = useSaver({
    draft,
    reread,
    onSaved: () => {
      // The list would otherwise show the old title and dates for a moment.
      client.removeQueries({ queryKey: tripListQuery(session).queryKey });
      leaveMessage(tripId, "Trip saved");
      leave();
    },
  });
  const locked = isLocked(saver.state);

  // The plan the form is an edit of, and what the form would hold without any edit. While a save is
  // under way both stay as they were for it; after that the form follows every new read. A restored
  // form starts from the plan it was typed over, which is only known by its values.
  const [followed, setFollowed] = useState(draft.restored === null ? plan : null);
  const [opened, setOpened] = useState(() => draft.restored?.opened ?? tripValues(plan));
  if (!locked && followed !== plan) {
    const latest = tripValues(plan);
    setFollowed(plan);
    setOpened(latest);
    form.setValues((now) => followPlan(now, opened, latest));
  }
  const base = followed ?? plan;
  useEffect(() => draft.keep(opened, values, !sameValues(opened, values)), [draft, opened, values]);
  const giveUp = () => {
    draft.drop();
    leave();
  };

  const edit = () => tripEdit(base, values, zones, () => uuidv7());

  // The values Save was last tapped for. The question shows while they would leave stops without a
  // day, so it also comes back, with the new list, when a save is refused for a stop added since.
  const [tappedFor, setTappedFor] = useState<TripValues | null>(null);
  const displaced = tappedFor === values ? edit().displaced : [];
  const asking = displaced.length > 0;
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && !asking) {
      form.ref.current?.querySelector<HTMLElement>('button[type="submit"]')?.focus();
    }
    wasAsking.current = asking;
  }, [asking, form.ref]);

  const save = () => {
    const found = tripErrors(values, zones) ?? editErrors(base, values, edit().changes);
    form.show(found);
    if (found !== null) {
      setTappedFor(null);
      return;
    }
    const { changes, displaced: stops } = edit();
    if (changes.length === 0) {
      giveUp();
      return;
    }
    setTappedFor(values);
    if (stops.length > 0 && !asking) {
      // The stops it names may have been moved since the last read.
      catchUp();
      return;
    }
    void saver.save(() => ({ kind: "changes", tripId, body: { changes } }));
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitSave(event.currentTarget, saver, save);
  };

  if (!canEditTrip(plan.trip.role) && !locked) return <ReadOnly onLeave={leave} />;
  return (
    <>
      <ScreenTitle ref={titleRef}>Edit trip</ScreenTitle>
      <RestoredNote draft={draft} unanswered={saver.state.phase === "unknown"} />
      <form ref={form.ref} noValidate onSubmit={submit} className="flex flex-col gap-5">
        <TripFields
          form={form}
          locked={locked}
          summary={editSummary(base, values)}
          mayBeEmpty={base.cities.length === 0}
        />
        {asking ? null : <SaveBar saver={saver} label="Save" onCancel={giveUp} onClose={giveUp} />}
      </form>
      {asking ? (
        <DisplacedQuestion
          stops={displaced}
          cities={base.cities}
          saver={saver}
          onSubmit={submit}
          onBack={() => setTappedFor(null)}
          onClose={giveUp}
        />
      ) : null}
    </>
  );
}

/** Another traveler can change this one's role while the form is open. */
function ReadOnly({ onLeave }: { onLeave: () => void }) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => titleRef.current?.focus(), []);
  return (
    <section className="flex flex-col items-start gap-4">
      <ScreenTitle ref={titleRef}>Edit trip</ScreenTitle>
      <p className="text-ink-dim">Your role on this trip doesn't allow changes.</p>
      <Button className={BUTTON_SECONDARY} onPress={onLeave}>
        Back to the trip
      </Button>
    </section>
  );
}

/** Asks before a save that takes days away from stops. It names every stop that moves. */
function DisplacedQuestion({
  stops,
  cities,
  saver,
  onSubmit,
  onBack,
  onClose,
}: {
  stops: readonly Stop[];
  cities: Itinerary["cities"];
  saver: TripSaver;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const question = useRef<HTMLHeadingElement>(null);
  useEffect(() => question.current?.focus(), []);
  const one = stops.length === 1;
  const onEscape = () => {
    if (saver.state.phase === "unknown") onClose();
    else if (!isLocked(saver.state)) onBack();
  };
  return (
    <Sheet onEscape={onEscape}>
      <form noValidate onSubmit={onSubmit} className="flex min-h-0 flex-col gap-4 p-6">
        <div>
          <Heading
            slot="title"
            ref={question}
            tabIndex={-1}
            className="text-xl font-bold text-ink outline-none"
          >
            {one ? "Move 1 stop?" : `Move ${stops.length} stops?`}
          </Heading>
          <p className="text-ink-dim">
            {one
              ? "1 stop is on a day you are removing. It will move to No day yet and keep its time."
              : `${stops.length} stops are on days you are removing. They will move to No day yet and keep their times.`}
          </p>
        </div>
        <ul
          aria-label="Stops that move"
          className="flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain"
        >
          {stops.map(({ id, title, date, fixedStartLocal, tz }) => (
            <li key={id}>
              <p className="font-semibold text-ink wrap-anywhere">{title}</p>
              <p className="text-sm text-ink-dim">
                {date === null ? null : dayDate(date)}
                {fixedStartLocal === null
                  ? null
                  : ` · ${stopTime(fixedStartLocal, tz, dayZone(cities, date))}`}
              </p>
            </li>
          ))}
        </ul>
        <SaveBar
          saver={saver}
          label={one ? "Move it and save" : "Move them and save"}
          cancelLabel="Go back"
          primaryStyle={`${BUTTON_PRIMARY} grow-[1.6] whitespace-nowrap`}
          onCancel={onBack}
          onClose={onClose}
        />
      </form>
    </Sheet>
  );
}
