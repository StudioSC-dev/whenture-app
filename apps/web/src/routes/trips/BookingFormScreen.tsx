import { Link, useNavigate } from "@tanstack/react-router";
import { BookingType } from "@whenture/contracts";
import { useEffect, useRef } from "react";
import { BookingForm } from "./BookingForm.tsx";
import {
  BookingMissing,
  BookingsFailed,
  BookingsFrame,
  LOST_ROLE,
  type LoadedBookings,
  ToAllBookings,
  WAS_CANCELLED,
} from "./BookingsFrame.tsx";
import { knownType } from "./booking-labels.ts";
import { canEditTrip } from "./days.ts";
import { plainWords } from "./labels.ts";
import { bookingScreen, bookingsScreen, useLeaveMessage } from "./trip-queries.ts";
import { CARD, FOCUS_RING, ScreenTitle, useTitleFocus } from "./ui.tsx";

/**
 * Leaves a form that can't be used: to its booking, or to the list for a new one. `message` is shown
 * there.
 */
function Elsewhere({
  tripId,
  bookingId,
  message,
}: {
  tripId: string;
  bookingId: string | null;
  message: string | null;
}) {
  const navigate = useNavigate();
  const leaveMessage = useLeaveMessage();
  const gone = useRef(false);
  useEffect(() => {
    if (gone.current) return;
    gone.current = true;
    const screen = bookingId === null ? bookingsScreen(tripId) : bookingScreen(bookingId);
    if (message !== null) leaveMessage(screen, message);
    void (bookingId === null
      ? navigate({ to: "/trips/$tripId/bookings", params: { tripId }, replace: true })
      : navigate({
          to: "/trips/$tripId/bookings/$bookingId",
          params: { tripId, bookingId },
          replace: true,
        }));
  });
  return null;
}

/** Why a form that was open can't be used any more, or null when it never was. */
function useLostRole(canEdit: boolean): string | null {
  const could = useRef(false);
  if (canEdit) could.current = true;
  return could.current && !canEdit ? LOST_ROLE : null;
}

/** `/trips/$tripId/bookings/new`: the type is picked first, then the form. */
export function NewBookingScreen({
  tripId,
  type,
  day,
}: {
  tripId: string;
  type: string | undefined;
  day: string | undefined;
}) {
  const known = knownType(type);
  return (
    <BookingsFrame
      tripId={tripId}
      screen={`${bookingsScreen(tripId)}/new`}
      back={known !== null ? null : day === undefined ? "list" : "trip"}
      day={day}
    >
      {(loaded) => <NewBooking {...loaded} type={known} day={day} />}
    </BookingsFrame>
  );
}

function NewBooking({
  plan,
  reread,
  type,
  day,
}: LoadedBookings & { type: BookingType | null; day: string | undefined }) {
  const navigate = useNavigate();
  const leaveMessage = useLeaveMessage();
  const tripId = plan.trip.id;
  const canEdit = canEditTrip(plan.trip.role);
  const message = useLostRole(canEdit);
  if (!canEdit) return <Elsewhere tripId={tripId} bookingId={null} message={message} />;
  if (type === null) return <TypeChoice tripId={tripId} day={day} />;
  return (
    <BookingForm
      key={type}
      task={{ kind: "add", type, day }}
      plan={plan}
      reread={reread}
      onSaved={(bookingId, text) => {
        leaveMessage(bookingScreen(bookingId), text);
        // Replaced, so Back doesn't return to a filled-in form.
        void navigate({
          to: "/trips/$tripId/bookings/$bookingId",
          params: { tripId, bookingId },
          replace: true,
        });
      }}
      onLeave={() =>
        void (plan.days.some(({ date }) => date === day)
          ? navigate({
              to: "/trips/$tripId",
              params: { tripId },
              search: day === undefined ? {} : { day },
              replace: true,
            })
          : navigate({ to: "/trips/$tripId/bookings", params: { tripId }, replace: true }))
      }
    />
  );
}

function TypeChoice({ tripId, day }: { tripId: string; day: string | undefined }) {
  const title = useTitleFocus();
  return (
    <>
      <header>
        <ScreenTitle ref={title}>Add booking</ScreenTitle>
        <p className="text-ink-dim">
          Add something you already booked elsewhere. Whenture never books or pays.
        </p>
      </header>
      <ul aria-label="What did you book?" className="grid grid-cols-2 gap-3">
        {BookingType.options.map((type) => (
          <li key={type}>
            <Link
              to="/trips/$tripId/bookings/new"
              params={{ tripId }}
              search={{ type, ...(day === undefined ? {} : { day }) }}
              replace
              className={`${CARD} ${FOCUS_RING} flex min-h-18 touch-manipulation items-center justify-center p-4 text-lg font-semibold text-ink hover:bg-surface-hover`}
            >
              {plainWords(type)}
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

/** `/trips/$tripId/bookings/$bookingId/edit` */
export function EditBookingScreen({ tripId, bookingId }: { tripId: string; bookingId: string }) {
  return (
    <BookingsFrame tripId={tripId} screen={`${bookingScreen(bookingId)}/edit`} back={null}>
      {(loaded) => <EditBooking {...loaded} bookingId={bookingId} />}
    </BookingsFrame>
  );
}

function EditBooking({
  plan,
  bookings,
  uncertain,
  loading,
  settled,
  savedUnread,
  reread,
  bookingId,
}: LoadedBookings & { bookingId: string }) {
  const navigate = useNavigate();
  const leaveMessage = useLeaveMessage();
  const tripId = plan.trip.id;
  const canEdit = canEditTrip(plan.trip.role);
  const lostRole = useLostRole(canEdit);
  const booking = bookings.find(({ id }) => id === bookingId);
  if (booking === undefined && !uncertain) return <BookingMissing tripId={tripId} />;
  if (booking === undefined && !loading) {
    return (
      <>
        <BookingsFailed saved={savedUnread} reread={reread} />
        <ToAllBookings tripId={tripId} />
      </>
    );
  }
  // The form starts from the latest values, not from ones this phone read a while ago.
  if (booking === undefined || !settled) {
    return <p className="text-ink-dim">Loading your booking</p>;
  }
  if (!canEdit || booking.status === "cancelled") {
    return (
      <Elsewhere
        tripId={tripId}
        bookingId={bookingId}
        message={canEdit ? WAS_CANCELLED : lostRole}
      />
    );
  }
  const toBooking = () =>
    void navigate({
      to: "/trips/$tripId/bookings/$bookingId",
      params: { tripId, bookingId },
      replace: true,
    });
  return (
    <BookingForm
      task={{ kind: "edit", booking }}
      plan={plan}
      reread={reread}
      onSaved={(_id, text) => {
        leaveMessage(bookingScreen(bookingId), text);
        toBooking();
      }}
      onLeave={toBooking}
    />
  );
}
