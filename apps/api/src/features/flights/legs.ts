import { BookingPartInput, MAX_FLIGHT_LEGS } from "@whenture/contracts";
import type { FlightLeg, FlightSide } from "@whenture/ports";
import type { z } from "zod";

/*
 * The legs a lookup keeps, from whatever a source gave: checked field by field, then chosen, in
 * the order of the ticket's rule 6. The same for every provider, the fake included.
 */

/** The booking form's checks for one end of a flight: what a field must pass to be kept. */
const end = BookingPartInput.shape.start.shape;
const CHECKS: Record<keyof FlightSide, z.ZodType> = {
  airport: end.airport,
  airportName: end.name,
  date: end.date,
  time: end.time,
  tz: end.tz,
  terminal: end.terminal,
};

/** The value as the booking form's check returns it, or null when it fails or is missing. */
function checked(field: keyof FlightSide, value: unknown): string | null {
  if (typeof value !== "string") return null;
  const result = CHECKS[field].safeParse(value);
  return result.success && typeof result.data === "string" ? result.data : null;
}

function sideOf(side: Partial<FlightSide> | undefined): FlightSide {
  return {
    airport: checked("airport", side?.airport),
    airportName: checked("airportName", side?.airportName),
    date: checked("date", side?.date),
    time: checked("time", side?.time),
    tz: checked("tz", side?.tz),
    terminal: checked("terminal", side?.terminal),
  };
}

/** Whether a side says where or when: an airport or a time. */
const usable = (side: FlightSide) => side.airport !== null || side.time !== null;

/**
 * The legs to store for a lookup on `date`: every field checked (one that fails becomes null and
 * the rest of the leg stays); then the legs that depart on `date` or have no departure date; then
 * those with an airport or a time on either side; in order of departure time, those without one
 * last; the first 4. Empty when nothing is left.
 */
export function chooseLegs(legs: readonly FlightLeg[], date: string): FlightLeg[] {
  return legs
    .map((leg) => ({ departure: sideOf(leg?.departure), arrival: sideOf(leg?.arrival) }))
    .filter((leg) => leg.departure.date === null || leg.departure.date === date)
    .filter((leg) => usable(leg.departure) || usable(leg.arrival))
    .map((leg, index) => ({ leg, index }))
    .sort((a, b) => {
      const [x, y] = [a.leg.departure.time, b.leg.departure.time];
      if (x === y) return a.index - b.index;
      if (x === null) return 1;
      if (y === null) return -1;
      return x < y ? -1 : 1;
    })
    .slice(0, MAX_FLIGHT_LEGS)
    .map(({ leg }) => leg);
}
