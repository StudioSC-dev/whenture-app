import type { BookingType } from "@whenture/contracts";
import { useId, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { flushSync } from "react-dom";
import { AirportField } from "./AirportField.tsx";
import { type Airports, airportSaid, airportTyped, chosenAirport, zoneAsText } from "./airports.ts";
import {
  type BookingErrors,
  changeEnd,
  departureDateChanged,
  detailsOpen,
  type EndValues,
  needsTime,
  newEnd,
  type PartValues,
  TYPE_RULES,
} from "./booking-form.ts";
import { minutesBetween } from "./booking-times.ts";
import { LookupMessage, LookupPanel, useFlightLookup } from "./FlightLookup.tsx";
import { filledTimes, fillPart, sidesOpened } from "./flight-lookup.ts";
import { durationLabel, nightsBetween, nightsLabel, plainWords } from "./labels.ts";
import { BUTTON_QUIET, BUTTON_QUIET_DANGER, CARD, Field, INPUT, InputField } from "./ui.tsx";
import { ZoneField } from "./ZoneField.tsx";

/** What the ends are called on the form. */
function sideWords(type: BookingType): { start: string; end: string } {
  if (TYPE_RULES[type].chain) return { start: "Departure", end: "Arrival" };
  if (type === "hotel") return { start: "Check-in", end: "Check-out" };
  return { start: "Start", end: "End" };
}

const PLACE: Partial<Record<BookingType, string>> = {
  flight: "Airport name (optional)",
  train: "Station",
  hotel: "Hotel name (optional)",
};

/** `About 4 hr 20 min`, `4 nights`, or null while that can't be told for certain. */
function lengthOf(type: BookingType, { start, end }: PartValues): string | null {
  if (end === null || start.date === "" || end.date === "") return null;
  if (type === "hotel") {
    return end.date > start.date ? nightsLabel(nightsBetween(start.date, end.date)) : null;
  }
  if (start.tz === null || end.tz === null) return null;
  const printed = ({ date, time }: EndValues, tz: string) => ({ date, time: time || null, tz });
  const minutes = minutesBetween(printed(start, start.tz), printed(end, end.tz));
  return minutes === null ? null : `About ${durationLabel(minutes)}`;
}

interface PartFieldsProps {
  type: BookingType;
  part: PartValues;
  /** `Flight 2`, or null when the booking has one part. */
  title: string | null;
  errors: BookingErrors;
  isDisabled: boolean;
  /** The airport table, which only a flight uses. */
  airports: Airports;
  /** `field` is the one that changed, as `BookingErrors` names it. */
  onChange: (field: string, part: PartValues) => void;
  /**
   * Changes the part as it is when the change lands, not as it was at this render. Without it the
   * change is made to this render's part. `filled` names the dates and times the change supplies.
   */
  onUpdate?: (update: (part: PartValues) => PartValues, filled: readonly string[]) => void;
  onRemove: () => void;
}

/** One flight, train, stay or visit on the form: its number and its two ends. */
export function PartFields({
  type,
  part,
  title,
  errors,
  isDisabled,
  airports,
  onChange,
  onUpdate,
  onRemove,
}: PartFieldsProps) {
  const { chain, needsEnd } = TYPE_RULES[type];
  const words = sideWords(type);
  const length = lengthOf(type, part);
  const flight = type === "flight";
  /** What the live region last read about an airport. */
  const [said, setSaid] = useState("");
  /** How many fills gave each end a terminal: each one opens its "More details". */
  const [opened, setOpened] = useState({ start: 0, end: 0 });
  // The table as it is when an answer lands, not when the button was pressed.
  const table = useRef(airports);
  table.current = airports;
  const lookup = useFlightLookup({
    number: part.number,
    date: part.start.date,
    isDisabled,
    onSaid: setSaid,
    onFill: (leg) => {
      const now = table.current;
      const update = (current: PartValues) =>
        fillPart(current, leg, now.kind === "ready" ? now.table : null);
      if (onUpdate) onUpdate(update, filledTimes(part.key, leg));
      else onChange(`${part.key}.lookup`, update(part));
      const sides = sidesOpened(leg);
      setOpened((count) => ({
        start: count.start + (sides.start ? 1 : 0),
        end: count.end + (sides.end ? 1 : 0),
      }));
    },
  });
  const message = useId();
  const ends = (["start", "end"] as const).map((side) => {
    const end = part[side];
    if (end === null) return null;
    return (
      <EndFields
        key={side}
        type={type}
        side={side}
        words={words[side]}
        shows={(field) => side === "start" || !part.checkOut || part.checkOut.own.includes(field)}
        about={title}
        end={end}
        at={`${part.key}.${side}`}
        errors={errors}
        isDisabled={isDisabled}
        airports={airports}
        opened={opened[side]}
        onSaid={setSaid}
        onChange={(field, values) => {
          const departureDate =
            flight && side === "start" && field === "date" && values.date !== undefined;
          if (departureDate) lookup.drop();
          const next = departureDate
            ? departureDateChanged(part, values.date ?? "")
            : changeEnd(part, side, values);
          onChange(`${part.key}.${side}.${field}`, next);
        }}
      />
    );
  });
  return (
    <fieldset
      data-part={part.key}
      data-airports={flight ? airports.kind : undefined}
      className={`${CARD} flex min-w-0 flex-col gap-4 p-4`}
    >
      <legend className="sr-only">{title ?? plainWords(type)}</legend>
      {title ? (
        <p aria-hidden="true" className="text-lg font-semibold text-ink">
          {title}
        </p>
      ) : null}
      {chain ? (
        <Field label={`${plainWords(type)} number (optional)`} error={errors[`${part.key}.number`]}>
          {(field) => (
            <input
              {...field}
              // The lookup's message explains the field without marking it wrong.
              aria-describedby={
                [field["aria-describedby"], lookup.state.kind === "failed" ? message : ""]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              type="text"
              autoCapitalize="characters"
              autoComplete="off"
              value={part.number}
              onChange={(event) => {
                if (flight) lookup.drop();
                onChange(`${part.key}.number`, { ...part, number: event.target.value });
              }}
              className={INPUT}
            />
          )}
        </Field>
      ) : null}
      {flight ? <LookupMessage lookup={lookup} id={message} /> : null}
      {flight ? <LookupPanel lookup={lookup} isDisabled={isDisabled} /> : null}
      {ends}
      <p aria-live="polite" className="font-semibold text-ink empty:hidden">
        {length}
      </p>
      {flight ? (
        <p aria-live="polite" data-airport-said className="sr-only">
          {said}
        </p>
      ) : null}
      {needsEnd ? null : part.end === null ? (
        <Button
          isDisabled={isDisabled}
          className={`${BUTTON_QUIET} -my-2`}
          onPress={() => onChange(`${part.key}.end`, { ...part, end: newEnd(part.start) })}
        >
          Add an end
        </Button>
      ) : (
        <Button
          isDisabled={isDisabled}
          className={`${BUTTON_QUIET} -my-2`}
          onPress={() => onChange(`${part.key}.end`, { ...part, end: null })}
        >
          Remove the end
        </Button>
      )}
      {title ? (
        <Button
          aria-label={`Remove ${title.toLowerCase()}`}
          isDisabled={isDisabled}
          className={`${BUTTON_QUIET_DANGER} -my-2`}
          onPress={onRemove}
        >
          Remove
        </Button>
      ) : null}
    </fieldset>
  );
}

interface EndFieldsProps {
  type: BookingType;
  side: "start" | "end";
  words: string;
  /** False for what a hotel's check-out shares with its check-in. */
  shows: (field: "tz" | "name" | "address") => boolean;
  /** The part's title, when there are several. */
  about: string | null;
  end: EndValues;
  /** This end's place in the form, for its errors. */
  at: string;
  errors: BookingErrors;
  isDisabled: boolean;
  airports: Airports;
  /** Goes up each time a lookup gives this end a terminal: its details open. */
  opened: number;
  /** Reads a sentence about a newly chosen airport in the part's live region. */
  onSaid: (text: string) => void;
  onChange: (field: keyof EndValues, values: Partial<EndValues>) => void;
}

/** A flight's terminal, airport name and address: closed, open, just opened, or waiting for the table. */
type Details = "closed" | "open" | "tapped" | "waiting";

function EndFields({
  type,
  side,
  words,
  shows,
  about,
  end,
  at,
  errors,
  isDisabled,
  airports,
  opened,
  onSaid,
  onChange,
}: EndFieldsProps) {
  const legend = useId();
  const flight = type === "flight";
  const text = (field: Exclude<keyof EndValues, "tz">) => ({
    name: `${at}.${field}`,
    value: end[field],
    onChange: (value: string) => onChange(field, { [field]: value }),
    error: errors[`${at}.${field}`],
  });
  const table = airports.kind === "ready" ? airports.table : null;
  const chosen = flight ? chosenAirport(table, end.airport) : null;
  const known = airports.kind === "loading" ? "loading" : (chosen?.name ?? null);

  // Few flights need them, so they wait behind a button. Once on screen they stay, even when emptied.
  const [details, setDetails] = useState<Details>(() => {
    if (!flight) return "open";
    const open = detailsOpen(end, known);
    return open === null ? "waiting" : open ? "open" : "closed";
  });
  const inside = ["terminal", "name", "address"].some((field) => `${at}.${field}` in errors);
  if (details === "waiting" && known !== "loading") {
    setDetails(detailsOpen(end, known) ? "open" : "closed");
  }
  if ((details === "closed" || details === "waiting") && inside) setDetails("open");
  const [openedSeen, setOpenedSeen] = useState(opened);
  if (opened !== openedSeen) {
    setOpenedSeen(opened);
    if (details === "closed" || details === "waiting") setDetails("open");
  }
  const shown = details === "open" || details === "tapped";

  // "Change" shows the zone search for the airport it was pressed for, until another one is chosen.
  const [changedFor, setChangedFor] = useState<string | null>(null);
  // A lookup that fills another airport closes it, as typing one does.
  if (changedFor !== null && chosen !== null && chosen.code !== changedFor) setChangedFor(null);
  const zoneText = changedFor === null ? zoneAsText(end.tz, chosen) : null;
  const zoneBox = useRef<HTMLDivElement>(null);
  const typeAirport = (airport: string) => {
    const before = chosenAirport(table, end.airport);
    const after = chosenAirport(table, airport);
    const next = airportTyped(end, table, airport);
    if (after !== null && after.code !== changedFor) setChangedFor(null);
    if (after !== null && after.code !== before?.code) onSaid(airportSaid(words, after, next.tz));
    // Emptied once the airport is lost, so choosing it again is read again.
    if (after === null && before !== null) onSaid("");
    onChange("airport", next);
  };

  const zone = `${about === null ? words : `${about} ${words.toLowerCase()}`} time zone`;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a legend can't sit in a flex layout
    <div role="group" aria-labelledby={legend} className="flex min-w-0 flex-col gap-3">
      <p id={legend} className="-mb-1 font-semibold text-ink">
        {words}
      </p>
      <div className="grid grid-cols-2 gap-3">
        <InputField label="Date" type="date" {...text("date")} />
        <InputField
          label={needsTime(type, side) ? "Time" : "Time (optional)"}
          type="time"
          {...text("time")}
        />
      </div>
      {shows("tz") ? (
        <div ref={zoneBox} className="contents">
          {zoneText !== null && chosen !== null ? (
            <ZoneText
              label={zone}
              text={zoneText}
              isDisabled={isDisabled}
              onChange={() => {
                // In the press itself, so a phone opens its keyboard. Not scrolled: the search
                // takes the text's place, and a scroll would close its list.
                flushSync(() => setChangedFor(chosen.code));
                zoneBox.current?.querySelector("input")?.focus({ preventScroll: true });
              }}
            />
          ) : (
            <ZoneField
              label={zone}
              zone={end.tz}
              choice={end.tz === null ? { kind: "auto" } : { kind: "picked", zone: end.tz }}
              error={errors[`${at}.tz`]}
              isDisabled={isDisabled}
              onChange={(choice) => {
                const tz = choice.kind === "picked" ? choice.zone : null;
                if (tz !== end.tz) onChange("tz", { tz });
              }}
            />
          )}
        </div>
      ) : null}
      {flight ? (
        <AirportField
          value={end.airport}
          table={table}
          chosen={chosen}
          name={`${at}.airport`}
          error={errors[`${at}.airport`]}
          onChange={typeAirport}
        />
      ) : null}
      {shown ? null : (
        <Button
          isDisabled={isDisabled}
          className={`${BUTTON_QUIET} -my-2`}
          onPress={() => setDetails("tapped")}
        >
          More details
        </Button>
      )}
      {shown && shows("name") ? (
        <InputField
          label={PLACE[type] ?? "Place name (optional)"}
          autoFocus={details === "tapped"}
          {...text("name")}
        />
      ) : null}
      {type === "train" || (flight && shown) ? (
        <InputField label="Terminal (optional)" {...text("terminal")} />
      ) : null}
      {shown && shows("address") ? (
        <InputField label="Address (optional)" {...text("address")} />
      ) : null}
    </div>
  );
}

/** A zone the chosen airport filled in, as text, with a button that brings the search back. */
function ZoneText({
  label,
  text,
  isDisabled,
  onChange,
}: {
  label: string;
  text: string;
  isDisabled: boolean;
  onChange: () => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p id={`${id}-label`} className="text-sm font-semibold text-ink-soft">
        {label}
      </p>
      <div className="flex min-h-11 items-center justify-between gap-3">
        <p id={`${id}-zone`} className="text-base text-ink">
          {text}
        </p>
        <Button
          isDisabled={isDisabled}
          aria-describedby={`${id}-label ${id}-zone`}
          className={BUTTON_QUIET}
          onPress={onChange}
        >
          Change
        </Button>
      </div>
    </div>
  );
}
