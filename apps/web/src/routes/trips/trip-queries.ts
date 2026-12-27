import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../../api/index.ts";
import { listTrips, readBookings, readTrip, TripReadError } from "../../api/trips.ts";

/**
 * Trips reload when a screen opens and when the app comes back to the front. `networkMode` is
 * "always" because the default pauses a request while offline, which looks like loading forever.
 */
export const TRIP_READS = {
  networkMode: "always",
  refetchOnMount: "always",
  refetchOnWindowFocus: "always",
} as const;

/** `session` (see `useSessionKey`) keeps one traveler's trips from ever showing for another. */
export function tripListQuery(session: number) {
  return {
    queryKey: ["trips", session],
    queryFn: ({ signal }: { signal: AbortSignal }) => listTrips(api, signal),
    ...TRIP_READS,
  };
}

export function tripQuery(session: number, tripId: string) {
  return {
    queryKey: ["trip", session, tripId],
    queryFn: ({ signal }: { signal: AbortSignal }) => readTrip(api, tripId, signal),
    ...TRIP_READS,
  };
}

/**
 * One trip, and two ways to read it again. `reread` is waited for, and answers false when it failed.
 * `catchUp` runs in the background: the screen follows what it finds, and a failure shows nothing.
 * `justRead` shows the result of a read that was made just before the screen opened, even a failed
 * one, and starts no other.
 */
export function useTrip(session: number, tripId: string, justRead: boolean) {
  const client = useQueryClient();
  const query = tripQuery(session, tripId);
  const trip = useQuery({
    ...query,
    ...(justRead ? { refetchOnMount: false, retryOnMount: false } : {}),
  });
  const reread = async (): Promise<boolean> => {
    const { isError } = await trip.refetch();
    // Let the screen show the new read before the caller acts on it.
    await new Promise((resolve) => setTimeout(resolve));
    return !isError;
  };
  const catchUp = (): void => {
    const lastRead = () => {
      const state = client.getQueryState(query.queryKey);
      return `${state?.dataUpdatedAt} ${state?.errorUpdatedAt}`;
    };
    const before = lastRead();
    readTrip(api, tripId, new AbortController().signal).then(
      (plan) => {
        // A read that ended meanwhile knows more than this one.
        if (lastRead() === before) client.setQueryData(query.queryKey, plan);
      },
      () => {},
    );
  };
  return { trip, reread, catchUp };
}

function bookingsQuery(session: number, tripId: string) {
  return {
    queryKey: ["bookings", session, tripId],
    queryFn: ({ signal }: { signal: AbortSignal }) => readBookings(api, tripId, signal),
    ...TRIP_READS,
  };
}

/** One trip's bookings. `justRead` is as in `useTrip`. */
export function useBookings(session: number, tripId: string, justRead: boolean) {
  return useQuery({
    ...bookingsQuery(session, tripId),
    ...(justRead ? { refetchOnMount: false, retryOnMount: false } : {}),
  });
}

/** One trip with its bookings. `reread` reads both, and answers false when either failed. */
export function useTripAndBookings(session: number, tripId: string, justRead: boolean) {
  const { trip, reread: rereadTrip } = useTrip(session, tripId, justRead);
  const bookings = useBookings(session, tripId, justRead);
  const reread = async (): Promise<boolean> => {
    const [tripRead, { isError }] = await Promise.all([rereadTrip(), bookings.refetch()]);
    await new Promise((resolve) => setTimeout(resolve));
    return tripRead && !isError;
  };
  return { trip, bookings, reread };
}

/** The trip doesn't exist, this traveler isn't on it, or the address isn't a trip id. */
export function isTripMissing(error: Error | null): boolean {
  return error instanceof TripReadError && (error.status === 404 || error.status === 400);
}

/** Message keys of the booking screens. */
export const bookingsScreen = (tripId: string) => `${tripId}/bookings`;
export const bookingScreen = (bookingId: string) => `booking/${bookingId}`;
/** Not a message: the id of the booking the list puts focus on. */
export const bookingsFocus = (tripId: string) => `${tripId}/bookings/focus`;

/**
 * A message for the screen that opens next, such as "Trip created". It is kept in memory with the
 * queries, so a sign-out or a reload drops it. `screen` is the trip id, or one of the keys above.
 * Read what that screen shows first: it shows that read's result and doesn't start its own.
 */
export function useLeaveMessage(): (screen: string, text: string) => void {
  const client = useQueryClient();
  return (screen, text) => {
    client.setQueryData(["arrival", screen], text);
  };
}

/**
 * Whether something was saved on this trip and its bookings haven't been read again since. `arrived`
 * says that the screen opened with such a save, `unread` that the last read failed. It is kept with
 * the queries, so it still holds on the next booking screen.
 */
export function useSavedUnread(
  tripId: string,
  arrived: boolean,
  unread: boolean,
): [savedUnread: boolean, set: () => void] {
  const client = useQueryClient();
  const [saved, setSaved] = useState(
    () => arrived || client.getQueryData(["saved-unread", tripId]) === true,
  );
  useEffect(() => {
    if (!unread) setSaved(false);
  }, [unread]);
  useEffect(() => {
    if (saved) client.setQueryData(["saved-unread", tripId], true);
    else client.removeQueries({ queryKey: ["saved-unread", tripId] });
  }, [client, tripId, saved]);
  return [saved && unread, () => setSaved(true)];
}

/** The message left for this screen, taken once. */
export function useArrivalMessage(screen: string): string | null {
  const client = useQueryClient();
  const [text] = useState(() => client.getQueryData<string>(["arrival", screen]) ?? null);
  useEffect(() => client.removeQueries({ queryKey: ["arrival", screen] }), [client, screen]);
  return text;
}
