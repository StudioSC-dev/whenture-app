import { Link } from "@tanstack/react-router";
import { Button } from "react-aria-components";
import { BookingsSection } from "./BookingsSection.tsx";
import type { Booking } from "./booking-labels.ts";
import type { ShownDay, Stop } from "./days.ts";
import { dayHeading, durationLabel, plainWords, stopTime } from "./labels.ts";
import { outOfTimeOrder } from "./position.ts";
import { BUTTON_ADD, BUTTON_QUIET, CARD, FOCUS_RING, PlusIcon } from "./ui.tsx";

/** Ids of a stop's card, its buttons, "Add stop" and the day's heading, so focus can be put on them. */
export const stopCardId = (stopId: string) => `stop-${stopId}`;
export const stopEditId = (stopId: string) => `edit-${stopId}`;
export const stopMoveId = (stopId: string) => `move-${stopId}`;
export const DAY_HEADING_ID = "day-heading";
export const ADD_STOP_ID = "add-stop";

interface DayViewProps {
  tripId: string;
  day: Exclude<ShownDay, { kind: "none" }>;
  bookings: readonly Booking[];
  canEdit: boolean;
  onAdd: () => void;
  onEdit: (stop: Stop) => void;
  onMove: (stop: Stop) => void;
}

/** One day of the trip, as a list of sections: the heading, the bookings, then the stops. */
export function DayView({ tripId, day, bookings, canEdit, onAdd, onEdit, onMove }: DayViewProps) {
  return (
    <div data-testid="day-view" className="flex flex-col gap-4">
      <DayTitle day={day} />
      {day.kind === "day" ? (
        <BookingsSection tripId={tripId} day={day} bookings={bookings} canEdit={canEdit} />
      ) : null}
      <StopsSection
        tripId={tripId}
        day={day}
        canEdit={canEdit}
        onAdd={onAdd}
        onEdit={onEdit}
        onMove={onMove}
      />
    </div>
  );
}

function DayTitle({ day }: Pick<DayViewProps, "day">) {
  if (day.kind === "unscheduled") {
    return <h2 className="text-xl font-bold text-ink">No day yet</h2>;
  }
  return (
    <div>
      <h2 id={DAY_HEADING_ID} tabIndex={-1} className="text-xl font-bold text-ink outline-none">
        {dayHeading(day.number, day.date)}
      </h2>
      <p className="text-ink-dim wrap-anywhere">{day.city ?? "No city"}</p>
      {day.theme ? <p className="text-ink-dim wrap-anywhere">{day.theme}</p> : null}
    </div>
  );
}

function StopsSection({
  tripId,
  day,
  canEdit,
  onAdd,
  onEdit,
  onMove,
}: Omit<DayViewProps, "bookings">) {
  // Stops with no day yet can belong to different days, so their times have no order to be out of.
  const late = day.kind === "day" ? outOfTimeOrder(day.stops) : new Set<string>();
  return (
    <div className="flex flex-col gap-3">
      {day.stops.length === 0 ? <p className="text-ink-dim">Nothing planned yet</p> : null}
      {day.stops.length > 0 ? (
        <ol aria-label="Stops" className="flex flex-col gap-3">
          {day.stops.map((stop) => (
            <StopCard
              key={stop.id}
              tripId={tripId}
              stop={stop}
              dayZone={day.zone}
              late={late.has(stop.id)}
              onEdit={canEdit ? () => onEdit(stop) : null}
              onMove={canEdit ? () => onMove(stop) : null}
            />
          ))}
        </ol>
      ) : null}
      {/* A stop needs a zone, and a trip with no cities has none to give it. */}
      {canEdit && day.zone !== null ? (
        <Button id={ADD_STOP_ID} className={BUTTON_ADD} onPress={onAdd}>
          <PlusIcon />
          Add stop
        </Button>
      ) : null}
    </div>
  );
}

interface StopCardProps {
  tripId: string;
  stop: Stop;
  dayZone: string | null;
  late: boolean;
  /** Null when this traveler can only read the trip. */
  onEdit: (() => void) | null;
  onMove: (() => void) | null;
}

function StopCard({ tripId, stop, dayZone, late, onEdit, onMove }: StopCardProps) {
  const time = stop.fixedStartLocal;
  return (
    <li
      id={stopCardId(stop.id)}
      tabIndex={-1}
      data-testid="stop"
      data-stop-id={stop.id}
      className={`${CARD} ${FOCUS_RING} relative flex flex-col gap-1 p-4`}
    >
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-xs font-semibold tracking-wider text-ink-dim uppercase">
          {plainWords(stop.kind)}
        </p>
        {time === null ? null : (
          <p className="text-right font-semibold text-ink">{stopTime(time, stop.tz, dayZone)}</p>
        )}
      </div>
      <h3 className="text-lg font-semibold text-ink wrap-anywhere">{stop.title}</h3>
      {stop.note ? (
        <p className="whitespace-pre-line text-ink-soft wrap-anywhere">{stop.note}</p>
      ) : null}
      {late ? (
        <p className="self-start rounded-full bg-warn-tint px-3 py-0.5 text-sm font-semibold text-warn">
          Out of time order
        </p>
      ) : null}
      {onEdit ? (
        // The whole card is the button. Another control on the card goes above it (`relative z-1`).
        <Button
          id={stopEditId(stop.id)}
          aria-label={`Edit ${stop.title}`}
          onPress={onEdit}
          className={`${FOCUS_RING} absolute inset-0 touch-manipulation rounded-2xl`}
        />
      ) : null}
      {stop.bookingId === null ? null : (
        <Link
          to="/trips/$tripId/bookings/$bookingId"
          params={{ tripId, bookingId: stop.bookingId }}
          aria-label={`Booked, ${stop.title}`}
          className={`${BUTTON_QUIET} relative z-1`}
        >
          Booked
        </Link>
      )}
      <div className="flex items-center justify-between gap-3 text-sm">
        <p className="text-ink-dim">
          {stop.durationMin > 0 ? `Allow ${durationLabel(stop.durationMin)}` : null}
        </p>
        <div className="flex items-center gap-2">
          {onMove ? (
            <Button
              id={stopMoveId(stop.id)}
              aria-label={`Move ${stop.title}`}
              onPress={onMove}
              className={`${FOCUS_RING} relative z-1 -my-3 min-h-11 min-w-11 touch-manipulation rounded-lg px-3 font-semibold text-ink-soft hover:text-ink`}
            >
              Move
            </Button>
          ) : null}
          {onEdit ? (
            <span aria-hidden="true" className="font-semibold text-ink-soft">
              Edit
            </span>
          ) : null}
        </div>
      </div>
    </li>
  );
}
