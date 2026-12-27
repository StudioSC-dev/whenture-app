import { IanaZone } from "@whenture/contracts";
import { useEffect, useState } from "react";
import { type AirportFill, airportChanged, type EndValues } from "./booking-form.ts";
import { zoneLabel } from "./labels.ts";

/*
 * The flight form's airport table (docs/adr/0006-airport-table.md): reading it, searching it, and
 * what an airport fills in. The table itself is a file of its own, fetched the first time a flight
 * form opens. Nothing here waits for it: until it arrives, there are no airports.
 */

export interface Airport {
  code: string;
  name: string;
  city: string;
  /** Two capital letters. */
  country: string;
  zone: string;
}

interface Row extends Airport {
  /** The name and city as `plain` makes them, for the search. */
  words: [name: string, city: string];
}

export interface AirportTable {
  rows: readonly Row[];
  byCode: ReadonlyMap<string, Row>;
  /** The source's licence notice, which has to travel with its data. */
  notice?: string;
}

/** The table as the form has it: still on its way, failed, or here. */
export type Airports =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; table: AirportTable };

/** For comparing names: no case, no accents. */
function plain(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .trim()
    .toLowerCase();
}

/** The table from its text: one airport a line, `code|name|city|country|zone`, sorted by code. */
export function airportTable(text: string): AirportTable {
  const rows: Row[] = [];
  for (const line of text.split("\n")) {
    const [code = "", name = "", city = "", country = "", zone = ""] = line.split("|");
    if (zone === "") continue;
    rows.push({ code, name, city, country, zone, words: [plain(name), plain(city)] });
  }
  return { rows, byCode: new Map(rows.map((row) => [row.code, row])) };
}

/** The airport field's text as the form sends it: trimmed, in capitals. */
const codeOf = (text: string) => text.trim().toUpperCase();

/** The airport whose code is the field's text, or null: there is none, or no table yet. */
export function chosenAirport(table: AirportTable | null, text: string): Airport | null {
  return table?.byCode.get(codeOf(text)) ?? null;
}

/** The most rows the search offers. */
export const MOST_OFFERED = 8;

/**
 * The airports offered for what was typed, from two characters on: the one with that code, then the
 * codes that start with it, then the names and cities that contain it, each in the table's order.
 */
export function searchAirports(table: AirportTable | null, text: string): Airport[] {
  const typed = text.trim();
  if (table === null || typed.length < 2) return [];
  const code = typed.toUpperCase();
  const words = plain(typed);
  const found = new Set<Row>();
  const exact = table.byCode.get(code);
  if (exact) found.add(exact);
  for (const row of table.rows) {
    if (found.size >= MOST_OFFERED) break;
    if (row.code.startsWith(code)) found.add(row);
  }
  for (const row of table.rows) {
    if (found.size >= MOST_OFFERED) break;
    if (row.words.some((one) => one.includes(words))) found.add(row);
  }
  return [...found].slice(0, MOST_OFFERED);
}

/** Whether the API, in this browser, takes a zone. */
export const zoneAccepted = (zone: string) => IanaZone.safeParse(zone).success;

/**
 * What an airport fills in: its name, and its zone when the zone check takes it. An airport whose
 * zone is refused fills in no zone.
 */
export function fillOf(
  airport: Airport | null,
  accepts: (zone: string) => boolean = zoneAccepted,
): AirportFill | null {
  if (airport === null) return null;
  return { tz: accepts(airport.zone) ? airport.zone : null, name: airport.name };
}

/**
 * An end after its airport field became `text`. The values are compared with the airport before's
 * own zone as the table has it, also one this browser refuses, since a value saved elsewhere can hold
 * it; only the new airport's zone has to pass the zone check to be filled in.
 */
export function airportTyped(
  end: EndValues,
  table: AirportTable | null,
  text: string,
  accepts: (zone: string) => boolean = zoneAccepted,
): EndValues {
  const before = chosenAirport(table, end.airport);
  const had = before === null ? null : { tz: before.zone, name: before.name };
  return airportChanged(end, text, had, fillOf(chosenAirport(table, text), accepts));
}

/** `Tokyo time` when the zone is the chosen airport's own, so it can show as text; otherwise null. */
export function zoneAsText(
  tz: string | null,
  airport: Airport | null,
  accepts: (zone: string) => boolean = zoneAccepted,
): string | null {
  const own = fillOf(airport, accepts)?.tz ?? null;
  return own !== null && tz === own ? zoneLabel(own) : null;
}

/** `Ninoy Aquino International Airport, Manila` */
export const airportLine = (airport: Airport) => `${airport.name}, ${airport.city}`;

/**
 * What the part's live region reads when an end's airport becomes `airport`: the side, the airport,
 * then its zone, the zone kept, or that one is still to choose.
 */
export function airportSaid(side: string, airport: Airport, tz: string | null): string {
  const zone =
    tz === null
      ? "Choose a time zone."
      : zoneAsText(tz, airport) !== null
        ? `${zoneLabel(tz)}.`
        : `Time zone kept as ${zoneLabel(tz)}.`;
  return `${side} airport: ${airportLine(airport)}. ${zone}`;
}

/** The one fetch of the table in this page. A failed one is tried again by the next form. */
let loading: Promise<AirportTable> | null = null;
let loaded: AirportTable | null = null;

function loadAirports(): Promise<AirportTable> {
  loading ??= import("./airport-table.ts").then(
    ({ NOTICE, ROWS }) => {
      loaded = { ...airportTable(ROWS), notice: NOTICE };
      return loaded;
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

/** The table, fetched once a form wants it. Its arrival changes nothing the traveler typed. */
export function useAirports(wanted: boolean): Airports {
  const [airports, setAirports] = useState<Airports>(() =>
    loaded === null ? { kind: "loading" } : { kind: "ready", table: loaded },
  );
  useEffect(() => {
    if (!wanted || airports.kind !== "loading") return;
    let live = true;
    loadAirports().then(
      (table) => live && setAirports({ kind: "ready", table }),
      () => live && setAirports({ kind: "failed" }),
    );
    return () => {
      live = false;
    };
  }, [wanted, airports.kind]);
  return airports;
}
