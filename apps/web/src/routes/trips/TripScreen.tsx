import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "react-aria-components";
import type { Itinerary } from "../../api/trips.ts";
import { DayStrip } from "./DayStrip.tsx";
import {
  ADD_STOP_ID,
  DAY_HEADING_ID,
  DayView,
  stopCardId,
  stopEditId,
  stopMoveId,
} from "./DayView.tsx";
import { canEditTrip, shownDay, stopsOn, UNSCHEDULED } from "./days.ts";
import { anyStopDraft, stopSlots } from "./draft-forms.ts";
import { drafts } from "./drafts.ts";
import { dateRange, nightsBetween, nightsLabel } from "./labels.ts";
import { StopTaskDialog } from "./MoveDialog.tsx";
import type { StopResult, StopTask } from "./StopDialog.tsx";
import { useSessionKey, useTraveler } from "./Trips.tsx";
import { isTripMissing, useArrivalMessage, useBookings, useTrip } from "./trip-queries.ts";
import { UnfinishedStops } from "./UnfinishedStops.tsx";
import {
  BackIcon,
  BUTTON_QUIET,
  BUTTON_SECONDARY,
  FOCUS_RING,
  Problem,
  ScreenTitle,
  StatusRegion,
  useStatusMessage,
} from "./ui.tsx";

/** `/trips/$tripId`: the trip's days, one at a time. `day` is the URL's `day`, unchecked. */
export function TripScreen({ tripId, day }: { tripId: string; day: string | undefined }) {
  const arrival = useArrivalMessage(tripId);
  const session = useSessionKey();
  const { trip, reread, catchUp } = useTrip(session, tripId, arrival !== null);
  const bookings = useBookings(session, tripId, false);
  const [message, announce] = useStatusMessage();
  const opened = trip.data !== undefined;
  useEffect(() => {
    if (opened && arrival !== null) announce(arrival);
  }, [opened, arrival, announce]);

  let content: ReactNode;
  if (isTripMissing(trip.error)) content = <TripMissing />;
  else if (trip.data !== undefined) {
    content = (
      <TripPlan
        plan={trip.data}
        bookings={bookings}
        day={day}
        unread={trip.isError}
        saved={arrival !== null}
        reread={reread}
        catchUp={catchUp}
        announce={announce}
      />
    );
  } else if (trip.isPending) {
    content = <p className="text-ink-dim">Loading your trip</p>;
  } else {
    content = (
      <Problem
        {...(arrival === null ? { title: "Something went wrong" } : {})}
        action={
          <Button className={BUTTON_SECONDARY} onPress={() => void trip.refetch()}>
            {arrival === null ? "Try again" : "Refresh"}
          </Button>
        }
      >
        {arrival === null
          ? navigator.onLine
            ? "Your trip could not be loaded."
            : "You're offline, so your trip could not be loaded."
          : "Saved. The latest plan could not be loaded."}
      </Problem>
    );
  }
  return (
    <main className="flex flex-col gap-4 pb-20">
      <Link
        to="/"
        className={`${FOCUS_RING} -ml-1 inline-flex min-h-11 touch-manipulation items-center gap-1 self-start rounded-lg pr-3 font-semibold text-ink-soft hover:text-ink`}
      >
        <BackIcon />
        Your trips
      </Link>
      {content}
      <StatusRegion message={message} />
    </main>
  );
}

export function TripMissing() {
  return (
    <section className="flex flex-col items-start gap-4">
      <ScreenTitle>Trip not found</ScreenTitle>
      <p className="text-ink-dim">
        It may have been deleted, or it belongs to someone who hasn't shared it with you.
      </p>
      <Link to="/" className={BUTTON_SECONDARY}>
        Go to your trips
      </Link>
    </section>
  );
}

interface TripPlanProps {
  plan: Itinerary;
  bookings: ReturnType<typeof useBookings>;
  day: string | undefined;
  /** The last read failed, so `plan` may be old. */
  unread: boolean;
  /** Opened right after a save. */
  saved: boolean;
  reread: () => Promise<boolean>;
  catchUp: () => void;
  announce: (text: string) => void;
}

function TripPlan({
  plan,
  bookings,
  day,
  unread,
  saved,
  reread,
  catchUp,
  announce,
}: TripPlanProps) {
  const { title, startDate, endDate, role } = plan.trip;
  const canEdit = canEditTrip(role);
  const shown = shownDay(plan, day);

  const titleRef = useRef<HTMLHeadingElement>(null);

  /** The open dialog. `id` is new each time, so it never opens with the last one's values. */
  const [dialog, setDialog] = useState<{ id: number; task: StopTask } | null>(null);
  const open = (task: StopTask) => setDialog((last) => ({ id: (last?.id ?? 0) + 1, task }));

  /** True from a save whose read failed until a read works: then the notice says "Saved". */
  const [savedUnread, setSavedUnread] = useState(saved);
  useEffect(() => {
    if (!unread) setSavedUnread(false);
  }, [unread]);

  /**
   * Where focus goes when the dialog closes: the first of these elements on screen, else "Add stop",
   * else the trip's title.
   * React Aria's own restore can run while the page behind the dialog is still inert, and then the
   * focus is lost. This effect runs after that has been undone.
   */
  const [focusOn, setFocusOn] = useState<readonly string[] | null>(null);
  useEffect(() => {
    if (focusOn === null) return;
    const found = [...focusOn, ADD_STOP_ID]
      .map((id) => document.getElementById(id))
      .find((element) => element !== null);
    (found ?? titleRef.current)?.focus();
    setFocusOn(null);
  }, [focusOn]);
  const close = (focus: readonly string[]) => {
    setDialog(null);
    setFocusOn(focus);
  };
  const opener =
    dialog === null || dialog.task.kind === "add"
      ? []
      : [(dialog.task.kind === "edit" ? stopEditId : stopMoveId)(dialog.task.stop.id)];

  // Another traveler can change this one's role while a dialog is open.
  const lostRole = dialog !== null && !canEdit;
  useEffect(() => {
    if (!lostRole) return;
    announce("Your role on this trip no longer allows changes");
    setDialog(null);
    setFocusOn([]);
  }, [lostRole, announce]);

  useEffect(() => titleRef.current?.focus({ preventScroll: true }), []);

  // Once no stop is left without a day, the URL says which day shows instead. Otherwise the next stop
  // to lose its day would take the screen back with it.
  const navigate = useNavigate();
  const firstDay = day === UNSCHEDULED && shown.kind === "day" ? shown.date : null;
  useEffect(() => {
    if (firstDay === null) return;
    void navigate({
      to: "/trips/$tripId",
      params: { tripId: plan.trip.id },
      search: { day: firstDay },
      replace: true,
      resetScroll: false,
    });
  }, [firstDay, navigate, plan.trip.id]);

  const onSaved = (result: StopResult, fresh: boolean) => {
    if (!fresh) setSavedUnread(true);
    if (result.kind === "added") {
      announce(`Added ${result.title}`);
      close([stopCardId(result.stopId)]);
    } else if (result.kind === "edited") {
      announce(`Saved ${result.title}`);
      close(opener);
    } else if (result.kind === "moved") {
      announce(
        result.to === null ? `Moved ${result.title}` : `Moved ${result.title} to ${result.to}`,
      );
      if (result.to === null) close([stopMoveId(result.stopId)]);
      // No stop is left without a day, so the plan read after the move shows the first day.
      else if (result.from === null && shown.kind === "day") close([DAY_HEADING_ID]);
      else close(result.nearby.map(stopCardId));
    } else {
      announce(`Removed ${result.title}`);
      close(result.nearby.map(stopCardId));
    }
  };

  // A stop or Move dialog isn't in the URL, so after a reload this screen offers to go on with it.
  const traveler = useTraveler();
  useSyncExternalStore(drafts.subscribe, drafts.version);
  const unfinished =
    dialog === null && canEdit ? drafts.list(traveler, stopSlots(plan.trip.id), anyStopDraft) : [];
  const goOnWith = (task: StopTask) => {
    const stopId = task.kind === "add" ? null : task.stop.id;
    const stop = plan.stops.find(({ id }) => id === stopId);
    const date = task.kind === "add" ? task.date : (stop ?? task.stop).date;
    if (date !== null || stopsOn(plan, null).length > 0) {
      void navigate({
        to: "/trips/$tripId",
        params: { tripId: plan.trip.id },
        search: { day: date ?? UNSCHEDULED },
        replace: true,
        resetScroll: false,
      });
    }
    open(task);
    if (task.kind === "move") catchUp();
  };

  const onClose = () => {
    close(opener);
    void reread().then((fresh) => {
      if (fresh) announce("This is the latest plan");
    });
  };

  return (
    <>
      <header>
        <div className="flex items-start justify-between gap-3">
          <ScreenTitle ref={titleRef}>{title}</ScreenTitle>
          {canEdit ? (
            <Link
              to="/trips/$tripId/edit"
              params={{ tripId: plan.trip.id }}
              className={`${BUTTON_QUIET} -mt-1.5 -mr-2 shrink-0`}
            >
              Edit trip
            </Link>
          ) : null}
        </div>
        {startDate !== null && endDate !== null ? (
          <p className="text-ink-dim">
            {dateRange(startDate, endDate, { year: true })} ·{" "}
            {nightsLabel(nightsBetween(startDate, endDate))}
          </p>
        ) : null}
      </header>
      <Link to="/trips/$tripId/bookings" params={{ tripId: plan.trip.id }} className={BUTTON_QUIET}>
        All bookings
      </Link>
      {unread ? <StalePlan saved={savedUnread} reread={reread} /> : null}
      <UnfinishedStops
        drafts={unfinished}
        onContinue={goOnWith}
        onDiscard={(slot) => {
          drafts.discard(traveler, slot);
          announce("Discarded what you typed");
          close([]);
        }}
      />
      {bookings.isError ? (
        <Problem
          action={
            <Button className={BUTTON_SECONDARY} onPress={() => void bookings.refetch()}>
              Try again
            </Button>
          }
        >
          Bookings could not be loaded.
        </Problem>
      ) : null}
      {shown.kind === "none" ? (
        <p className="text-ink-dim">No dates yet</p>
      ) : (
        <>
          <DayStrip plan={plan} shown={shown} />
          <DayView
            tripId={plan.trip.id}
            day={shown}
            bookings={bookings.data?.bookings ?? []}
            canEdit={canEdit}
            onAdd={() => {
              if (shown.zone === null) return;
              const date = shown.kind === "day" ? shown.date : null;
              open({ kind: "add", date, zone: shown.zone });
            }}
            onEdit={(stop) => open({ kind: "edit", stop })}
            onMove={(stop) => {
              open({ kind: "move", stop });
              // What a move changes depends on the stop's booking, and on the stops around it.
              catchUp();
            }}
          />
        </>
      )}
      {dialog && canEdit ? (
        <StopTaskDialog
          key={dialog.id}
          task={dialog.task}
          plan={plan}
          reread={reread}
          onSaved={onSaved}
          onCancel={() => close(opener)}
          onClose={onClose}
        />
      ) : null}
    </>
  );
}

/** The plan on screen may be old. "Refresh" only reads. */
export function StalePlan({ saved, reread }: { saved: boolean; reread: () => Promise<boolean> }) {
  const [reading, setReading] = useState(false);
  return (
    <Problem
      action={
        <Button
          className={BUTTON_SECONDARY}
          isPending={reading}
          onPress={() => {
            setReading(true);
            void reread().then(() => setReading(false));
          }}
        >
          {reading ? "Refreshing" : "Refresh"}
        </Button>
      }
    >
      {saved
        ? "Saved. The latest plan could not be loaded."
        : "The latest plan could not be loaded. This one may be out of date."}
    </Problem>
  );
}
