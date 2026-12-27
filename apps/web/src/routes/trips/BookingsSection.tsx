import { Link } from "@tanstack/react-router";
import { bookingCards } from "./booking-days.ts";
import { type Booking, statusWords } from "./booking-labels.ts";
import type { ShownDay } from "./days.ts";
import { plainWords } from "./labels.ts";
import { BUTTON_ADD, CARD, FOCUS_RING, PlusIcon } from "./ui.tsx";

const STATUS_STYLE: Record<string, string> = {
  pending_confirm: "bg-warn-tint text-warn",
  confirmed: "bg-good-tint text-good",
};

export function BookingStatus({ status }: { status: string }) {
  return (
    <span
      className={`shrink-0 rounded-full px-2.5 py-0.5 text-sm font-semibold ${STATUS_STYLE[status] ?? "bg-surface-sunken text-ink-soft"}`}
    >
      {statusWords(status)}
    </span>
  );
}

/** The type and the status, on one line at the top of a booking's card. */
export function BookingKind({ booking }: { booking: Booking }) {
  return (
    <span className="flex items-center justify-between gap-3">
      <span className="text-xs font-semibold tracking-wider text-ink-dim uppercase">
        {plainWords(booking.bookingType)}
      </span>
      <BookingStatus status={booking.status} />
    </span>
  );
}

export const BOOKING_CARD = `${CARD} ${FOCUS_RING} flex touch-manipulation flex-col gap-1 p-4 hover:bg-surface-hover`;

/** The bookings of one day, above its stops, and a way to add one. */
export function BookingsSection({
  tripId,
  day,
  bookings,
  canEdit,
}: {
  tripId: string;
  day: Extract<ShownDay, { kind: "day" }>;
  bookings: readonly Booking[];
  canEdit: boolean;
}) {
  const cards = bookingCards(bookings, day.date, day.city === null ? null : day.zone);
  return (
    <section aria-label="Bookings" className="flex flex-col gap-3 empty:hidden">
      {cards.length > 0 ? (
        <ol className="flex flex-col gap-3">
          {cards.map(({ key, booking, about, lines }) => (
            <li key={key} data-testid="booking">
              <Link
                to="/trips/$tripId/bookings/$bookingId"
                params={{ tripId, bookingId: booking.id }}
                className={BOOKING_CARD}
              >
                <BookingKind booking={booking} />
                <h3 className="text-lg font-semibold text-ink wrap-anywhere">{booking.title}</h3>
                {about === null ? null : <p className="text-ink-soft wrap-anywhere">{about}</p>}
                {lines.map(({ text, today }) => (
                  <p key={text} className={today ? "font-semibold text-ink" : "text-ink-dim"}>
                    {text}
                  </p>
                ))}
              </Link>
            </li>
          ))}
        </ol>
      ) : null}
      {canEdit ? (
        <Link
          to="/trips/$tripId/bookings/new"
          params={{ tripId }}
          search={{ day: day.date }}
          className={BUTTON_ADD}
        >
          <PlusIcon />
          Add booking
        </Link>
      ) : null}
    </section>
  );
}
