import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { useSyncExternalStore } from "react";
import { api } from "./api/index.ts";
import { CloudSignIn } from "./auth/CloudSignIn.tsx";
import { SignIn } from "./auth/SignIn.tsx";
import { tokenStore } from "./auth/token-store.ts";
import { parseMonthPath, parseMonthQuery } from "./month-contract.ts";
import { queryClient } from "./query-client.ts";
import { MonthRouteError, MonthView } from "./routes/Month.tsx";
import { loadMonth } from "./routes/month-loader.ts";
import { NotFound } from "./routes/NotFound.tsx";
import { EditBookingScreen, NewBookingScreen } from "./routes/trips/BookingFormScreen.tsx";
import { BookingScreen } from "./routes/trips/BookingScreen.tsx";
import { BookingsScreen } from "./routes/trips/BookingsScreen.tsx";
import { drafts } from "./routes/trips/drafts.ts";
import { EditTripScreen } from "./routes/trips/EditTripScreen.tsx";
import { NewTripScreen } from "./routes/trips/NewTripScreen.tsx";
import { TripScreen } from "./routes/trips/TripScreen.tsx";
import { TripsView } from "./routes/trips/Trips.tsx";
import { YearLoading, YearRouteError, YearView } from "./routes/year/Year.tsx";
import { loadYear } from "./routes/year/year-loader.ts";
import { parseYearSearch } from "./routes/year/year-search.ts";
import { visitOf, type YearDeps } from "./routes/year/year-visit.ts";
import { parseRawSearch, stringifyRawSearch } from "./search.ts";
import { CostsLater } from "./shell/pages/CostsLater.tsx";
import { PrepLater } from "./shell/pages/PrepLater.tsx";
import { WhenLater } from "./shell/pages/WhenLater.tsx";
import { YouLater } from "./shell/pages/YouLater.tsx";
import { Shell } from "./shell/Shell.tsx";
import { TripSections } from "./shell/TripSections.tsx";

function useToken(): string | null {
  return useSyncExternalStore(tokenStore.subscribe, tokenStore.get, tokenStore.get);
}

/**
 * Every route is protected: with no bearer the sign-in screen renders in place of the route, so
 * its inputs are not looked at and no API request is made. The cloud build signs in with OpenID
 * Connect; the home build keeps the dev bearer paste.
 *
 * Everything below is keyed by who is signed in, so another traveler starts with fresh screens and
 * never sees what the last one typed. With a cookie session the key is the traveler the server
 * confirmed, not the cookie: the same traveler's new cookie, or an answer that got lost, closes no
 * open form. Signed in, the shell frames every screen.
 */
function Root() {
  const token = useToken();
  if (token === null) return __WHENTURE_PROFILE__ === "cloud" ? <CloudSignIn /> : <SignIn />;
  return (
    <Shell
      pageKey={token}
      onSignedOut={() => {
        if (__WHENTURE_PROFILE__ === "cloud") drafts.forgetAll();
      }}
    >
      <Outlet />
    </Shell>
  );
}

const rootRoute = createRootRoute({
  component: Root,
  ...(__WHENTURE_PROFILE__ === "cloud" ? { notFoundComponent: NotFound } : {}),
});

/**
 * The year route: `local` is validated with YearQuery's field (a failure renders the typed
 * invalid_input state and nothing is requested), and its loader makes the one year request, only
 * when a bearer is present. The placeholder shows with no wait while the request is pending, on a
 * revisit too (a blocking reload, so a cached grid never stands in for the pending request).
 * The deps carry the navigation (`visit`), so every navigation, even to the same URL or to one that
 * only adds ignored keys, is its own match with its own request and never joins an earlier one;
 * only `local` reaches the request, and absent and `false` both ask for the unfiltered year. While
 * a kept match reloads (a new bearer), the placeholder shows too. Matches are never reused, so none
 * is kept in the cache.
 */
const yearRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  validateSearch: parseYearSearch,
  loaderDeps: ({ search }): YearDeps => ({
    local: search.local,
    visit: visitOf(router.history.location),
  }),
  loader: {
    handler: ({ deps, abortController }) =>
      loadYear(
        {
          client: api,
          queryClient,
          getToken: tokenStore.get,
          getGeneration: tokenStore.generation,
        },
        { local: deps.local === true },
        abortController.signal,
      ),
    staleReloadMode: "blocking",
  },
  pendingComponent: YearLoading,
  pendingMs: 0,
  pendingMinMs: 0,
  gcTime: 0,
  errorComponent: YearRouteError,
  component: function Year() {
    const reloading = yearRoute.useMatch({ select: (match) => match.isFetching === "loader" });
    const load = yearRoute.useLoaderData();
    const local = yearRoute.useSearch().local === true;
    if (reloading) return <YearLoading />;
    return <YearView load={load} local={local} />;
  },
});

/**
 * The month route owns its loader contract: params are parsed with MonthPath and search params
 * with MonthQuery (a failure renders the typed invalid_input state and nothing is requested), and
 * its loader makes the one month request, only when a bearer is present.
 */
export const monthRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/destinations/$destinationId/month",
  params: { parse: parseMonthPath, stringify: (params) => params },
  validateSearch: parseMonthQuery,
  loaderDeps: ({ search }) => search,
  loader: ({ params, deps }) =>
    loadMonth(
      { client: api, queryClient, getToken: tokenStore.get, getGeneration: tokenStore.generation },
      params,
      deps,
    ),
  errorComponent: MonthRouteError,
  component: function Month() {
    const params = monthRoute.useParams();
    const search = monthRoute.useSearch();
    return (
      <MonthView
        destinationId={params.destinationId}
        month={search.month}
        load={monthRoute.useLoaderData()}
      />
    );
  },
});

/** The cloud build's trip screens. */
const tripsRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: TripsView,
});

const newTripRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/trips/new",
  component: NewTripScreen,
});

/** The selected day is in the URL. It is only checked against the trip once the trip is loaded. */
const tripRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/trips/$tripId",
  validateSearch: (search: Record<string, unknown>): { day?: string } =>
    typeof search.day === "string" ? { day: search.day } : {},
  component: function Trip() {
    const { tripId } = tripRoute.useParams();
    const { day } = tripRoute.useSearch();
    return (
      <>
        <TripSections tripId={tripId} />
        <TripScreen key={tripId} tripId={tripId} day={day} />
      </>
    );
  },
});

const editTripRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/trips/$tripId/edit",
  component: function EditTrip() {
    const { tripId } = editTripRoute.useParams();
    return <EditTripScreen key={tripId} tripId={tripId} />;
  },
});

const bookingsRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/trips/$tripId/bookings",
  component: function Bookings() {
    const { tripId } = bookingsRoute.useParams();
    return (
      <>
        <TripSections tripId={tripId} />
        <BookingsScreen key={tripId} tripId={tripId} />
      </>
    );
  },
});

/** `type` is picked on the screen when it is missing; `day` is the day a new booking starts on. */
const newBookingRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/trips/$tripId/bookings/new",
  validateSearch: (search: Record<string, unknown>): { type?: string; day?: string } => ({
    ...(typeof search.type === "string" ? { type: search.type } : {}),
    ...(typeof search.day === "string" ? { day: search.day } : {}),
  }),
  component: function NewBooking() {
    const { tripId } = newBookingRoute.useParams();
    const { type, day } = newBookingRoute.useSearch();
    return <NewBookingScreen key={tripId} tripId={tripId} type={type} day={day} />;
  },
});

const bookingRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/trips/$tripId/bookings/$bookingId",
  component: function Booking() {
    const { tripId, bookingId } = bookingRoute.useParams();
    return <BookingScreen key={bookingId} tripId={tripId} bookingId={bookingId} />;
  },
});

const editBookingRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/trips/$tripId/bookings/$bookingId/edit",
  component: function EditBooking() {
    const { tripId, bookingId } = editBookingRoute.useParams();
    return <EditBookingScreen key={bookingId} tripId={tripId} bookingId={bookingId} />;
  },
});

/** A trip's Prep and Costs come later. They show for any trip id: checking it would need a read. */
const prepRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/trips/$tripId/prep",
  component: function Prep() {
    const { tripId } = prepRoute.useParams();
    return (
      <>
        <TripSections tripId={tripId} />
        <PrepLater />
      </>
    );
  },
});

const costsRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/trips/$tripId/costs",
  component: function Costs() {
    const { tripId } = costsRoute.useParams();
    return (
      <>
        <TripSections tripId={tripId} />
        <CostsLater />
      </>
    );
  },
});

/** The cloud build's When comes later: the price screens are the home build's. */
const whenRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/when",
  component: WhenLater,
});

/** You comes later, in both builds. */
const youRoute = /* @__PURE__ */ createRoute({
  getParentRoute: () => rootRoute,
  path: "/you",
  component: YouLater,
});

/**
 * Every route of both builds, for the router's type registration only: links are typed against it.
 * No build has all of them, so the home screens link only to the price routes and the cloud screens
 * only to the trip routes. `/` is in both, and is typed as the year route.
 */
type RouteTree = ReturnType<
  typeof rootRoute.addChildren<
    readonly [
      typeof yearRoute,
      typeof monthRoute,
      typeof newTripRoute,
      typeof tripRoute,
      typeof editTripRoute,
      typeof bookingsRoute,
      typeof newBookingRoute,
      typeof bookingRoute,
      typeof editBookingRoute,
      typeof prepRoute,
      typeof costsRoute,
      typeof whenRoute,
      typeof youRoute,
    ]
  >
>;

/**
 * The tree this build uses. Every route above is created with a pure call and used by one tree only,
 * except `/you`, which both have, so each bundle drops the other's routes and every module only
 * they import. A price screen's path is not found in the cloud build, and a trip's path is not
 * found in the home build.
 */
const routeTree = (__WHENTURE_PROFILE__ === "cloud"
  ? rootRoute.addChildren([
      tripsRoute,
      newTripRoute,
      tripRoute,
      editTripRoute,
      bookingsRoute,
      newBookingRoute,
      bookingRoute,
      editBookingRoute,
      prepRoute,
      costsRoute,
      whenRoute,
      youRoute,
    ])
  : rootRoute.addChildren([yearRoute, monthRoute, youRoute])) as unknown as RouteTree;

export const router = createRouter({
  routeTree,
  parseSearch: parseRawSearch,
  stringifySearch: stringifyRawSearch,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export function AppRouter() {
  return <RouterProvider router={router} />;
}
