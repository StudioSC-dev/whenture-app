import { CalendarDotsIcon, UserCircleIcon } from "@phosphor-icons/react";
import type { PlaceSet } from "./places.tsx";

/** The home build's places: When holds the year and the month; You comes later. */
export const homePlaces: PlaceSet = {
  marker: "places-home",
  places: [
    {
      name: "When",
      to: "/",
      icon: CalendarDotsIcon,
      routeIds: ["/", "/destinations/$destinationId/month"],
    },
    { name: "You", to: "/you", icon: UserCircleIcon, routeIds: ["/you"] },
  ],
  NewTrip: null,
};
