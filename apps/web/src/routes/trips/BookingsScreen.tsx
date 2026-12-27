import { Link } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { BookingsFrame, type LoadedBookings } from "./BookingsFrame.tsx";
import { BOOKING_CARD, BookingKind } from "./BookingsSection.tsx";
import { type Booking, bookingDates, outsideTrip } from "./booking-labels.ts";
import { canEditTrip } from "./days.ts";
import { bookingsFocus, bookingsScreen, useArrivalMessage } from "./trip-queries.ts";
import { BUTTON_ADD, PlusIcon, ScreenTitle } from "./ui.tsx";

/** `/trips/$tripId/bookings`: every booking of the trip, cancelled ones included. */
export function BookingsScreen({ tripId }: { tripId: string }) {
  return (
    <BookingsFrame tripId={tripId} screen={bookingsScreen(tripId)} back="trip">
      {(loaded) => <BookingList {...loaded} />}
    </BookingsFrame>
  );
}

const cardId = (bookingId: string) => `booking-${bookingId}`;

function BookingList({ plan, bookings, current }: LoadedBookings) {
  const { trip } = plan;
  const title = useRef<HTMLHeadingElement>(null);
  // After a removal, focus goes to the booking next to the removed one.
  const next = useArrivalMessage(bookingsFocus(trip.id));
  useEffect(() => {
    const card = next === null ? null : document.getElementById(cardId(next));
    (card ?? title.current)?.focus({ preventScroll: card === null });
  }, [next]);
  return (
    <>
      <header>
        <ScreenTitle ref={title}>All bookings</ScreenTitle>
        <p className="text-ink-dim wrap-anywhere">{trip.title}</p>
      </header>
      {bookings.length === 0 ? (
        current && <p className="text-ink-dim">No bookings yet</p>
      ) : (
        <ol aria-label="Bookings" className="flex flex-col gap-3">
          {bookings.map((booking) => (
            <li key={booking.id} data-testid="booking">
              <BookingCard booking={booking} trip={trip} />
            </li>
          ))}
        </ol>
      )}
      {canEditTrip(trip.role) ? (
        <Link to="/trips/$tripId/bookings/new" params={{ tripId: trip.id }} className={BUTTON_ADD}>
          <PlusIcon />
          Add booking
        </Link>
      ) : null}
    </>
  );
}

function BookingCard({
  booking,
  trip,
}: {
  booking: Booking;
  trip: LoadedBookings["plan"]["trip"];
}) {
  return (
    <Link
      id={cardId(booking.id)}
      to="/trips/$tripId/bookings/$bookingId"
      params={{ tripId: trip.id, bookingId: booking.id }}
      className={BOOKING_CARD}
    >
      <BookingKind booking={booking} />
      <h2 className="text-lg font-semibold text-ink wrap-anywhere">{booking.title}</h2>
      <p className="text-ink-dim">{bookingDates(booking)}</p>
      {outsideTrip(booking, trip) ? (
        <p className="font-semibold text-warn">Outside your trip dates</p>
      ) : null}
    </Link>
  );
}
