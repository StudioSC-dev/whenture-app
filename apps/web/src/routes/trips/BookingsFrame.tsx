import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import { Button } from "react-aria-components";
import type { Itinerary } from "../../api/trips.ts";
import type { Booking } from "./booking-labels.ts";
import { StalePlan, TripMissing } from "./TripScreen.tsx";
import { useSessionKey } from "./Trips.tsx";
import {
  isTripMissing,
  useArrivalMessage,
  useSavedUnread,
  useTripAndBookings,
} from "./trip-queries.ts";
import {
  BackIcon,
  BUTTON_SECONDARY,
  FOCUS_RING,
  Problem,
  ScreenTitle,
  StatusRegion,
  useStatusMessage,
  useTitleFocus,
} from "./ui.tsx";

/** Told on the screen that opens when a form closes because the traveler's role changed. */
export const LOST_ROLE = "Your role on this trip no longer allows changes";
/** Told on the booking's page when its form closes because the booking was cancelled. */
export const WAS_CANCELLED = "This booking was cancelled, so it can't be edited. Restore it first.";
/** Every other message a screen opens with says that something was saved. */
const NOT_SAVED: readonly string[] = [LOST_ROLE, WAS_CANCELLED];

export interface LoadedBookings {
  plan: Itinerary;
  bookings: readonly Booking[];
  /** False when the last read of the bookings failed, so these are from before it. */
  current: boolean;
  /** A read is on its way, or the last one failed: something missing here may still exist. */
  uncertain: boolean;
  loading: boolean;
  /** Both have been read since this screen opened, or could not be. */
  settled: boolean;
  reread: () => Promise<boolean>;
  announce: (text: string) => void;
  /** Something was saved, and what is here is from before: no read has worked since. */
  savedUnread: boolean;
  /** Call it after such a save. The failed read's notice then says "Saved". */
  setSavedUnread: () => void;
}

interface BookingsFrameProps {
  tripId: string;
  /** This screen's message key, see `useLeaveMessage`. */
  screen: string;
  /** Where the link at the top goes. A form has none: it has Cancel, and its own notices. */
  back: "trip" | "list" | null;
  /** The day the trip opens on. */
  day?: string | undefined;
  children: (loaded: LoadedBookings) => ReactNode;
}

/**
 * What every booking screen has around it: the link back, the trip and its bookings read side by
 * side, the notices when a read fails, and the status region.
 */
export function BookingsFrame({ tripId, screen, back, day, children }: BookingsFrameProps) {
  const arrival = useArrivalMessage(screen);
  const saved = arrival !== null && !NOT_SAVED.includes(arrival);
  const { trip, bookings, reread } = useTripAndBookings(useSessionKey(), tripId, arrival !== null);
  const [message, announce] = useStatusMessage();
  useEffect(() => {
    if (arrival !== null) announce(arrival);
  }, [arrival, announce]);

  const unread = trip.isError || bookings.isError;
  const [savedUnread, setSavedUnread] = useSavedUnread(tripId, saved, unread);
  const loaded = trip.data !== undefined && bookings.data !== undefined;
  const loading = trip.isFetching || bookings.isFetching;

  let content: ReactNode;
  if (isTripMissing(trip.error)) content = <TripMissing />;
  else if (trip.data !== undefined && bookings.data !== undefined) {
    content = (
      <>
        {unread && back !== null ? <StalePlan saved={savedUnread} reread={reread} /> : null}
        {children({
          plan: trip.data,
          bookings: bookings.data.bookings,
          current: !bookings.isError,
          uncertain: unread || loading,
          loading,
          settled: trip.isFetchedAfterMount && bookings.isFetchedAfterMount,
          reread,
          announce,
          savedUnread,
          setSavedUnread,
        })}
      </>
    );
  } else if (loading && !unread) {
    content = <p className="text-ink-dim">Loading bookings</p>;
  } else {
    content = <BookingsFailed saved={savedUnread} reread={reread} />;
  }
  return (
    <main className="mx-auto flex w-full max-w-xl flex-col gap-4 pb-20">
      {back === null && loaded ? null : (
        <Link
          to={back === "trip" ? "/trips/$tripId" : "/trips/$tripId/bookings"}
          params={{ tripId }}
          search={back === "trip" && day !== undefined ? { day } : {}}
          className={`${FOCUS_RING} -ml-1 inline-flex min-h-11 touch-manipulation items-center gap-1 self-start rounded-lg pr-3 font-semibold text-ink-soft hover:text-ink`}
        >
          <BackIcon />
          {back === "trip" ? "Trip plan" : "All bookings"}
        </Link>
      )}
      {content}
      <StatusRegion message={message} />
    </main>
  );
}

/** The bookings could not be read, and there is nothing to show instead. */
export function BookingsFailed({
  saved,
  reread,
}: {
  saved: boolean;
  reread: () => Promise<boolean>;
}) {
  return (
    <Problem
      {...(saved ? {} : { title: "Something went wrong" })}
      action={
        <Button className={BUTTON_SECONDARY} onPress={() => void reread()}>
          {saved ? "Refresh" : "Try again"}
        </Button>
      }
    >
      {saved
        ? "Saved. The latest plan could not be loaded."
        : navigator.onLine
          ? "Bookings could not be loaded."
          : "You're offline, so bookings could not be loaded."}
    </Problem>
  );
}

/** A booking that isn't among the ones read so far. A failed read has its own notice. */
export function BookingUnread({ loading }: { loading: boolean }) {
  return loading ? <p className="text-ink-dim">Loading your booking</p> : null;
}

/** Shown only when the bookings were read and this one isn't among them. */
export function BookingMissing({ tripId }: { tripId: string }) {
  const title = useTitleFocus();
  return (
    <section className="flex flex-col items-start gap-4">
      <ScreenTitle ref={title}>Booking not found</ScreenTitle>
      <p className="text-ink-dim">It may have been removed from this trip.</p>
      <ToAllBookings tripId={tripId} />
    </section>
  );
}

/** The way back from a screen that has no booking to show. */
export function ToAllBookings({ tripId }: { tripId: string }) {
  return (
    <Link to="/trips/$tripId/bookings" params={{ tripId }} className={BUTTON_SECONDARY}>
      Go to all bookings
    </Link>
  );
}
