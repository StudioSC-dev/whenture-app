import { Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, type Ref, useEffect, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { BookingFacts, PartCards } from "./BookingDetails.tsx";
import { BookingQuestion, type BookingTask } from "./BookingQuestion.tsx";
import {
  BookingMissing,
  BookingsFrame,
  BookingUnread,
  LOST_ROLE,
  type LoadedBookings,
} from "./BookingsFrame.tsx";
import { BookingKind } from "./BookingsSection.tsx";
import type { Booking } from "./booking-labels.ts";
import { canEditTrip } from "./days.ts";
import { FilesSection } from "./FilesSection.tsx";
import { SaveBar } from "./SaveBar.tsx";
import { isLocked } from "./saving.ts";
import { bookingScreen, bookingsFocus, bookingsScreen, useLeaveMessage } from "./trip-queries.ts";
import { BUTTON_QUIET, BUTTON_QUIET_DANGER, BUTTON_SECONDARY, ScreenTitle } from "./ui.tsx";
import { submitSave, useSaver } from "./use-saver.ts";

/** `/trips/$tripId/bookings/$bookingId`: one booking, and what can be done with it. */
export function BookingScreen({ tripId, bookingId }: { tripId: string; bookingId: string }) {
  return (
    <BookingsFrame tripId={tripId} screen={bookingScreen(bookingId)} back="list">
      {(loaded) => <OneBooking {...loaded} bookingId={bookingId} />}
    </BookingsFrame>
  );
}

/**
 * Where focus goes next: the title, the button that asked a question, or one of the two main
 * buttons. `restore` is the main one of a cancelled booking, `edit` the one beside it.
 */
type FocusOn = "title" | BookingTask | "edit" | "restore";

/** The id of the button that asks. It is looked up, because a tap on an iPhone doesn't focus it. */
const askId = (task: BookingTask) => `ask-${task}`;

interface Asking {
  task: BookingTask;
  /** Kept here, because a removed booking is off the list before the question closes. */
  booking: Booking;
  /** The next booking on the list, else the one before. */
  nearby: string | undefined;
}

function OneBooking({
  bookingId,
  plan,
  bookings,
  uncertain,
  loading,
  reread,
  announce,
  savedUnread,
  setSavedUnread,
}: LoadedBookings & { bookingId: string }) {
  const navigate = useNavigate();
  const leaveMessage = useLeaveMessage();
  const tripId = plan.trip.id;
  const canEdit = canEditTrip(plan.trip.role);

  const [asking, setAsking] = useState<Asking | null>(null);
  const [restored, setRestored] = useState(false);
  /** New after each saved change, so the buttons start again with nothing saved. */
  const [round, setRound] = useState(0);
  /** A change sent with those buttons is on its way, or may have been applied. */
  const [settling, setSettling] = useState(false);
  /** Counts the changes started outside the files, in the same step, so a late file read sees them. */
  const elsewhere = useRef(0);

  const found = bookings.findIndex(({ id }) => id === bookingId);
  const booking = bookings[found] ?? asking?.booking;
  const missing = booking === undefined;

  const title = useRef<HTMLHeadingElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const [focusOn, setFocusOn] = useState<FocusOn | null>("title");
  // After the change is on screen: until then the page behind a question can't take focus.
  // The same goes for a booking that a later read brings.
  useEffect(() => {
    if (focusOn === null || missing) return;
    const beside = main.current?.querySelector("a, button:not([type=submit])");
    const target = {
      title: title.current,
      cancel: document.getElementById(askId("cancel")),
      // The "Remove" of a cancelled booking is beside its main button.
      remove: document.getElementById(askId("remove")) ?? beside,
      edit: beside,
      restore: main.current?.querySelector("button[type=submit]"),
    }[focusOn];
    (target instanceof HTMLElement ? target : title.current)?.focus();
    setFocusOn(null);
  }, [focusOn, missing]);

  // Another traveler can change this one's role while the screen is open.
  const couldEdit = useRef(canEdit);
  useEffect(() => {
    if (couldEdit.current && !canEdit) {
      announce(LOST_ROLE);
      setAsking(null);
      setFocusOn("title");
    }
    couldEdit.current = canEdit;
  }, [canEdit, announce]);

  if (booking === undefined) {
    return uncertain ? <BookingUnread loading={loading} /> : <BookingMissing tripId={tripId} />;
  }

  const leaveQuestion = () => {
    setAsking(null);
    setFocusOn(asking?.task ?? "title");
  };
  const showLatest = () => {
    void reread().then((fresh) => {
      if (fresh) announce("This is the latest plan");
    });
  };
  const onRemoved = (nearby: string | undefined) => {
    leaveMessage(bookingsScreen(tripId), `Removed ${booking.title}`);
    if (nearby !== undefined) leaveMessage(bookingsFocus(tripId), nearby);
    void navigate({ to: "/trips/$tripId/bookings", params: { tripId }, replace: true });
  };
  const onCancelled = (fresh: boolean) => {
    if (!fresh) setSavedUnread();
    announce(`Cancelled ${booking.title}`);
    setAsking(null);
    setRestored(false);
    // Without a new read there is no "Restore" yet.
    setFocusOn(fresh ? "restore" : "title");
  };

  return (
    <>
      <header className="flex flex-col gap-1">
        <BookingKind booking={booking} />
        <ScreenTitle ref={title}>{booking.title}</ScreenTitle>
      </header>
      <PartCards type={booking.bookingType} parts={booking.parts} />
      <BookingFacts booking={booking} plan={plan} />
      <FilesSection
        tripId={tripId}
        booking={booking}
        canEdit={canEdit}
        waiting={savedUnread || settling}
        settling={settling}
        elsewhere={elsewhere}
        reread={reread}
        announce={announce}
        setSavedUnread={setSavedUnread}
        showLatest={showLatest}
      />
      {restored && booking.stopIds.length === 0 ? (
        <p className="rounded-xl bg-info-tint p-3 text-info">Choose its planned stops again</p>
      ) : null}
      <p className="text-ink-dim">
        When confirmed, a priced booking replaces the estimates of the stops it covers.
      </p>
      {canEdit ? (
        <BookingActions
          key={round}
          main={main}
          tripId={tripId}
          booking={booking}
          outdated={savedUnread}
          reread={reread}
          onSettling={setSettling}
          onStart={() => {
            elsewhere.current += 1;
          }}
          onSaved={(status, fresh) => {
            if (!fresh) setSavedUnread();
            announce(`${status === "confirmed" ? "Confirmed" : "Restored"} ${booking.title}`);
            setRestored(status !== "confirmed");
            setRound(round + 1);
            setFocusOn("edit");
          }}
          onClose={() => {
            setRound(round + 1);
            setFocusOn("edit");
            showLatest();
          }}
          onAsk={(task) => {
            elsewhere.current += 1;
            setAsking({ task, booking, nearby: (bookings[found + 1] ?? bookings[found - 1])?.id });
          }}
        />
      ) : null}
      {asking && canEdit ? (
        <BookingQuestion
          tripId={tripId}
          booking={booking}
          task={asking.task}
          gone={found === -1}
          reread={reread}
          onCancel={leaveQuestion}
          onClose={() => {
            leaveQuestion();
            showLatest();
          }}
          onSaved={(fresh) =>
            asking.task === "remove" ? onRemoved(asking.nearby) : onCancelled(fresh)
          }
        />
      ) : null}
    </>
  );
}

interface BookingActionsProps {
  /** The row with the main buttons, so focus can be put on one of them. */
  main: Ref<HTMLDivElement>;
  tripId: string;
  booking: Booking;
  /** A change was saved after `booking` was read, so only "Edit" is offered: it reads again. */
  outdated: boolean;
  reread: () => Promise<boolean>;
  onSettling: (settling: boolean) => void;
  /** Called as a change is sent, before anything on screen shows it. */
  onStart: () => void;
  onSaved: (status: "confirmed" | "pending_confirm", fresh: boolean) => void;
  onClose: () => void;
  onAsk: (task: BookingTask) => void;
}

/** Confirm or Restore saves at once; Cancel booking and Remove ask first. */
function BookingActions({
  main,
  tripId,
  booking,
  outdated,
  reread,
  onSettling,
  onStart,
  onSaved,
  onClose,
  onAsk,
}: BookingActionsProps) {
  const navigate = useNavigate();
  const cancelled = booking.status === "cancelled";
  const sent = useRef<"confirmed" | "pending_confirm">("confirmed");
  const saver = useSaver({ reread, onSaved: (_write, fresh) => onSaved(sent.current, fresh) });
  const idle = saver.state.phase === "editing";
  const locked = isLocked(saver.state);
  useEffect(() => {
    onSettling(locked);
    return () => onSettling(false);
  }, [locked, onSettling]);
  const params = { tripId, bookingId: booking.id };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitSave(event.currentTarget, saver, () => {
      void saver.save(() => {
        onStart();
        sent.current = cancelled ? "pending_confirm" : "confirmed";
        const change = { bookingId: booking.id, status: sent.current };
        return {
          kind: "changes",
          tripId,
          body: { changes: [{ type: "booking.update", ...change }] },
        };
      });
    });
  };

  if (cancelled && outdated) return null;
  return (
    <>
      <div ref={main} className="flex flex-col">
        {(booking.status === "confirmed" || outdated) && idle ? (
          <Link
            to="/trips/$tripId/bookings/$bookingId/edit"
            params={params}
            className={BUTTON_SECONDARY}
          >
            Edit
          </Link>
        ) : (
          <form noValidate onSubmit={submit}>
            <SaveBar
              saver={saver}
              label={cancelled ? "Restore" : "Confirm"}
              cancelLabel={cancelled ? "Remove" : "Edit"}
              onCancel={() => {
                if (cancelled) onAsk("remove");
                else void navigate({ to: "/trips/$tripId/bookings/$bookingId/edit", params });
              }}
              onClose={onClose}
            />
          </form>
        )}
      </div>
      {cancelled ? null : (
        <div className="flex justify-between gap-3">
          <Button
            id={askId("cancel")}
            className={BUTTON_QUIET}
            isDisabled={outdated || locked}
            onPress={() => onAsk("cancel")}
          >
            Cancel booking
          </Button>
          <Button
            id={askId("remove")}
            className={BUTTON_QUIET_DANGER}
            isDisabled={outdated || locked}
            onPress={() => onAsk("remove")}
          >
            Remove
          </Button>
        </div>
      )}
    </>
  );
}
