import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useSyncExternalStore } from "react";
import { Button } from "react-aria-components";
import { TRIP_LIST_LIMIT, type TripList } from "../../api/trips.ts";
import { type CloudSession, cloudSession } from "../../auth/cloud-session.ts";
import { cookieMarker, isCookieMarker } from "../../auth/cookie-session.ts";
import { tokenStore } from "../../auth/token-store.ts";
import { queryClient } from "../../query-client.ts";
import { drafts } from "./drafts.ts";
import { dateRange, nightsBetween, nightsLabel, plainWords } from "./labels.ts";
import { tripListQuery } from "./trip-queries.ts";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, CARD, FOCUS_RING, Problem, ScreenTitle } from "./ui.tsx";

type Me = { kind: "ok"; userId: string } | { kind: "unknown_user" } | { kind: "error" };

/**
 * `GET /v1/me`: the cloud API's session check. A cookie session asks through `session`, so this
 * answer and the one asked for at the front follow one order. A pasted bearer asks directly: the
 * route is not in the committed contract (the home build's typed client). A 401 signs out.
 */
export async function fetchMe(
  token: string,
  signal: AbortSignal,
  session: Pick<CloudSession, "check"> = cloudSession,
): Promise<Me> {
  if (isCookieMarker(token)) {
    const answer = await session.check();
    return answer.kind === "signed-in" ? { kind: "ok", userId: answer.userId } : { kind: "error" };
  }
  const res = await fetch(new URL("/v1/me", window.location.origin), {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    cache: "no-store",
    signal,
  });
  if (res.status === 401) {
    tokenStore.clear();
    queryClient.clear();
    return { kind: "error" };
  }
  if (res.status === 403) return { kind: "unknown_user" };
  if (!res.ok) return { kind: "error" };
  const body = (await res.json()) as { userId?: unknown };
  return typeof body.userId === "string" ? { kind: "ok", userId: body.userId } : { kind: "error" };
}

/**
 * The traveler the server confirmed, from the marker that stands for the session cookie. Null with a
 * pasted bearer, which says nothing about whose it is, and when nobody is signed in.
 */
function travelerOf(token: string | null): string | null {
  return token !== null && isCookieMarker(token) ? token.slice(cookieMarker("").length) : null;
}

/** Whose drafts may be shown and kept now. */
export function useTraveler(): string | null {
  return travelerOf(useSyncExternalStore(tokenStore.subscribe, tokenStore.get, tokenStore.get));
}

/**
 * Changes with every credential change, so it belongs in the key of everything a traveler reads:
 * one session's answer is never shown for another. Every trip screen uses it, so this is also where
 * what somebody else typed in this tab is deleted. An expired sign-in deletes nothing: the same
 * traveler may come back.
 */
export function useSessionKey(): number {
  const token = useSyncExternalStore(tokenStore.subscribe, tokenStore.get, tokenStore.get);
  useEffect(() => {
    if (token !== null) drafts.keepOnly(travelerOf(token));
  }, [token]);
  return useSyncExternalStore(tokenStore.subscribe, tokenStore.generation);
}

/** The signed-in traveler, from the API's session check. */
export function useMe() {
  const token = useSyncExternalStore(tokenStore.subscribe, tokenStore.get, tokenStore.get);
  const session = useSessionKey();
  return useQuery({
    queryKey: ["me", session],
    queryFn: ({ signal }) =>
      token === null ? Promise.resolve<Me>({ kind: "error" }) : fetchMe(token, signal),
    enabled: token !== null,
    networkMode: "always",
  });
}

const STATUS_STYLE: Record<string, string> = {
  idea: "bg-idea-tint text-idea",
  booked: "bg-good-tint text-good",
  active: "bg-info-tint text-info",
};

/**
 * The cloud build's home screen: the traveler's trips, newest first. The session check and the trips
 * load side by side. This is the only trip file that imports from `auth/`; other trip screens use
 * `useMe`, `useSessionKey` and `useTraveler` from here.
 */
export function TripsView() {
  const me = useMe();
  const trips = useQuery(tripListQuery(useSessionKey()));
  const retry = () => {
    void me.refetch();
    void trips.refetch();
  };

  if (me.data?.kind === "unknown_user") {
    return (
      <Problem title="This account has no access">
        You signed in, but this account is not one of the travelers on Whenture.
      </Problem>
    );
  }

  let content: ReactNode;
  const found = trips.data?.trips ?? [];
  if (found.length > 0) {
    content = (
      <>
        {trips.isError ? (
          <TripsProblem retry={retry}>
            Your latest trips could not be loaded. These may be out of date.
          </TripsProblem>
        ) : null}
        <ul aria-label="Your trips" className="grid gap-3 sm:grid-cols-2">
          {found.map((trip) => (
            <TripCard key={trip.id} trip={trip} />
          ))}
        </ul>
        {trips.data?.nextCursor ? (
          <p className="text-ink-dim">Showing your {TRIP_LIST_LIMIT} newest trips</p>
        ) : null}
      </>
    );
  } else if (trips.isError || me.isError || me.data?.kind === "error") {
    content = (
      <TripsProblem retry={retry}>
        {navigator.onLine
          ? "Your trips could not be loaded."
          : "You're offline, so your trips could not be loaded."}
      </TripsProblem>
    );
  } else if (trips.data === undefined || me.data === undefined) {
    content = <p className="text-ink-dim">Loading your trips</p>;
  } else {
    content = (
      <section
        data-testid="trips-empty"
        data-user-id={me.data.userId}
        className={`${CARD} flex flex-col gap-1 p-5`}
      >
        <p className="text-lg font-semibold text-ink">No trips yet</p>
        <p className="text-ink-dim">Add your cities and dates, then plan each day.</p>
      </section>
    );
  }
  return (
    <main className="flex flex-col gap-4 pb-10">
      <div className="flex items-center justify-between gap-3">
        <ScreenTitle>Your trips</ScreenTitle>
        <Link to="/trips/new" className={`${BUTTON_PRIMARY} shrink-0 md:hidden`}>
          New trip
        </Link>
      </div>
      {content}
    </main>
  );
}

function TripsProblem({ retry, children }: { retry: () => void; children: ReactNode }) {
  return (
    <Problem
      action={
        <Button className={BUTTON_SECONDARY} onPress={retry}>
          Try again
        </Button>
      }
    >
      {children}
    </Problem>
  );
}

function TripCard({ trip }: { trip: TripList["trips"][number] }) {
  const { id, title, status, startDate, endDate } = trip;
  return (
    <li>
      <Link
        to="/trips/$tripId"
        params={{ tripId: id }}
        className={`${CARD} ${FOCUS_RING} flex h-full touch-manipulation flex-col items-start gap-1 p-4 hover:bg-surface-hover`}
      >
        <span
          className={`rounded-full px-2.5 py-0.5 text-sm font-semibold ${STATUS_STYLE[status] ?? "bg-surface-sunken text-ink-soft"}`}
        >
          {plainWords(status)}
        </span>
        <h2 className="text-lg font-semibold text-ink wrap-anywhere">{title}</h2>
        <p className="text-ink-dim">
          {startDate !== null && endDate !== null
            ? `${dateRange(startDate, endDate, { year: true })} · ${nightsLabel(nightsBetween(startDate, endDate))}`
            : "No dates yet"}
        </p>
      </Link>
    </li>
  );
}
