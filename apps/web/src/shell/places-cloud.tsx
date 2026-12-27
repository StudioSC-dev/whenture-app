import {
  CalendarDotsIcon,
  PlusIcon,
  SuitcaseRollingIcon,
  UserCircleIcon,
} from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { PlaceSet } from "./places.tsx";

/** The top bar's New trip: the new-trip page, as the list's own link opens it. */
function NewTrip() {
  return (
    <Link
      to="/trips/new"
      className={cn(
        buttonVariants(),
        "h-ctl gap-2 bg-page px-4 text-ink shadow-glow transition-none hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-banner-ink dark:bg-ink dark:text-banner",
      )}
    >
      <PlusIcon className="size-5" weight="bold" aria-hidden />
      New trip
    </Link>
  );
}

/** The cloud build's places: When comes later, Trips holds every trip screen, You comes later. */
export const cloudPlaces: PlaceSet = {
  marker: "places-cloud",
  places: [
    { name: "When", to: "/when", icon: CalendarDotsIcon, routeIds: ["/when"] },
    {
      name: "Trips",
      to: "/",
      icon: SuitcaseRollingIcon,
      routeIds: [
        "/",
        "/trips/new",
        "/trips/$tripId",
        "/trips/$tripId/edit",
        "/trips/$tripId/bookings",
        "/trips/$tripId/bookings/new",
        "/trips/$tripId/bookings/$bookingId",
        "/trips/$tripId/bookings/$bookingId/edit",
        "/trips/$tripId/prep",
        "/trips/$tripId/costs",
      ],
    },
    { name: "You", to: "/you", icon: UserCircleIcon, routeIds: ["/you"] },
  ],
  NewTrip,
};
