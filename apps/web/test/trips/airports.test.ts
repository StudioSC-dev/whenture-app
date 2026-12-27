import { BookingPartInput, OriginCode } from "@whenture/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ROWS } from "../../src/routes/trips/airport-table.ts";
import {
  type AirportTable,
  airportTable,
  airportTyped,
  searchAirports,
  zoneAccepted,
} from "../../src/routes/trips/airports.ts";
import {
  addBooking,
  departureDateChanged,
  detailsOpen,
  type EndValues,
  newBookingValues,
  type PartValues,
} from "../../src/routes/trips/booking-form.ts";
import { bookingDraft, newBookingSlot } from "../../src/routes/trips/draft-forms.ts";
import { uuidv7 } from "../../src/routes/trips/ids.ts";
import { PartFields } from "../../src/routes/trips/PartFields.tsx";
import { browserZones } from "../../src/routes/trips/zones.ts";
import { plan } from "./plan.ts";

/** The code the browser scenarios use as one the table doesn't have. */
const UNKNOWN = "QQQ";

const NAIA = "Ninoy Aquino International Airport";
const HANEDA = "Tokyo International Airport";
const MANILA = "Asia/Manila";
const TOKYO = "Asia/Tokyo";
const BANGKOK = "Asia/Bangkok";

/** A small table in the real table's form. */
const fixture = (...lines: string[]) => airportTable(lines.join("\n"));
const TABLE = fixture(
  `BKK|Suvarnabhumi Airport|Bangkok|TH|${BANGKOK}`,
  `HND|${HANEDA}|Tokyo|JP|${TOKYO}`,
  `MNL|${NAIA}|Manila|PH|${MANILA}`,
);

const EMPTY: EndValues = {
  date: "",
  time: "",
  tz: null,
  name: "",
  airport: "",
  terminal: "",
  address: "",
};
const end = (over: Partial<EndValues>): EndValues => ({ ...EMPTY, ...over });

/** The end after its airport field became `text`, as the form does it. */
function typed(
  from: EndValues,
  text: string,
  table: AirportTable | null = TABLE,
  accepts: (zone: string) => boolean = zoneAccepted,
): EndValues {
  return airportTyped(from, table, text, accepts);
}

describe("the airport field is a search", () => {
  test("search gives the exact code, then code prefixes, then names and cities, eight at most", () => {
    // The real codes are all three letters, so no query of the real table reaches all three
    // groups. This table's longer codes show the order.
    const table = fixture(
      "AAA|Manila Example Airport|Example City|PH|Asia/Manila",
      "BBB|Example Field|Mannheim|DE|Europe/Berlin",
      "CCC|Germán Example Field|Example City|AR|America/Argentina/Buenos_Aires",
      "DDD|Example Strip|Romanby|GB|Europe/London",
      "EEE|Roman Example Field|Example City|IT|Europe/Rome",
      "FFF|Example Field|Manta|EC|America/Guayaquil",
      "MAN|Exact Example Field|Example City|GB|Europe/London",
      "MANA|Alpha Example Field|Example City|US|America/Chicago",
      "MANB|Bravo Example Field|Example City|US|America/Chicago",
      "MANC|Charlie Example Field|Example City|US|America/Chicago",
      "SCR|Scandinavian Mountains Example Airport|Sälen|SE|Europe/Stockholm",
      "ZZZ|Example Field|Example City|US|America/Chicago",
    );
    const codes = (text: string) => searchAirports(table, text).map(({ code }) => code);

    expect(codes("man")).toEqual(["MAN", "MANA", "MANB", "MANC", "AAA", "BBB", "CCC", "DDD"]);
    expect(new Set(codes("man")).size).toBe(8);
    expect(codes(" Man ")).toEqual(codes("man"));

    expect(codes("")).toEqual([]);
    expect(codes("m")).toEqual([]);
    expect(codes(" m ")).toEqual([]);
    expect(codes("ma")).toHaveLength(8);

    expect(codes("salen")).toEqual(["SCR"]);
    expect(codes("Sälen")).toEqual(codes("salen"));
    expect(codes("germán")).toEqual(codes("german"));
    expect(codes("german")).toEqual(["CCC"]);

    expect(searchAirports(null, "man")).toEqual([]);
  });
});

describe("zone and name follow the airport, by value", () => {
  test("zone and name follow the airport unless they differ", () => {
    // Empty values are filled.
    const manila = typed(EMPTY, "MNL");
    expect(manila).toEqual(end({ airport: "MNL", tz: MANILA, name: NAIA }));

    // MNL then HND replaces both.
    expect(typed(manila, "HND")).toEqual(end({ airport: "HND", tz: TOKYO, name: HANEDA }));

    // A zone that differs stays while the name follows.
    expect(typed({ ...manila, tz: BANGKOK }, "HND")).toEqual(
      end({ airport: "HND", tz: BANGKOK, name: HANEDA }),
    );
    // A name that differs stays while the zone follows.
    expect(typed({ ...manila, name: "Example Manila Airport" }, "HND")).toEqual(
      end({ airport: "HND", tz: TOKYO, name: "Example Manila Airport" }),
    );

    // A known code changed to an unknown one empties values that matched...
    expect(typed(manila, UNKNOWN)).toEqual(end({ airport: UNKNOWN, tz: null, name: "" }));
    // ...and keeps ones that differ.
    expect(typed({ ...manila, tz: BANGKOK, name: "Example" }, UNKNOWN)).toEqual(
      end({ airport: UNKNOWN, tz: BANGKOK, name: "Example" }),
    );

    // Unfinished text changed to a known code fills only empty values.
    expect(typed(end({ airport: "MN", tz: BANGKOK }), "MNL")).toEqual(
      end({ airport: "MNL", tz: BANGKOK, name: NAIA }),
    );
    expect(typed(end({ airport: "MN", name: "Example" }), "MNL")).toEqual(
      end({ airport: "MNL", tz: MANILA, name: "Example" }),
    );

    // `mnl` counts as MNL, and the text stays as typed.
    expect(typed(EMPTY, " mnl ")).toEqual(end({ airport: " mnl ", tz: MANILA, name: NAIA }));
    expect(typed(typed(EMPTY, "mnl"), "HND")).toEqual(
      end({ airport: "HND", tz: TOKYO, name: HANEDA }),
    );

    // With no table nothing changes but the text.
    expect(typed(EMPTY, "MNL", null)).toEqual(end({ airport: "MNL" }));
    const byHand = end({ airport: "MNL", tz: MANILA, name: NAIA });
    expect(typed(byHand, "HND", null)).toEqual({ ...byHand, airport: "HND" });

    // A zone check that refuses the new airport's zone: a matching zone is emptied, a differing one
    // stays, and the name still follows.
    const noTokyo = (zone: string) => zone !== TOKYO;
    expect(typed(manila, "HND", TABLE, noTokyo)).toEqual(
      end({ airport: "HND", tz: null, name: HANEDA }),
    );
    expect(typed({ ...manila, tz: BANGKOK }, "HND", TABLE, noTokyo)).toEqual(
      end({ airport: "HND", tz: BANGKOK, name: HANEDA }),
    );
    expect(typed(EMPTY, "HND", TABLE, noTokyo)).toEqual(
      end({ airport: "HND", tz: null, name: HANEDA }),
    );
    // The reverse: a value equal to the airport before's zone as the table has it follows, even when
    // this browser refuses that zone (a booking saved elsewhere can hold it).
    const tokyo = end({ airport: "HND", tz: TOKYO, name: HANEDA });
    expect(typed(tokyo, "MNL", TABLE, noTokyo)).toEqual(
      end({ airport: "MNL", tz: MANILA, name: NAIA }),
    );
    expect(typed({ ...tokyo, tz: BANGKOK }, "MNL", TABLE, noTokyo)).toEqual(
      end({ airport: "MNL", tz: BANGKOK, name: NAIA }),
    );
  });

  test("a zone the contract accepts is applied even when the browser's list lacks it", () => {
    const alias = "US/Eastern";
    expect(zoneAccepted(alias)).toBe(true);
    expect(browserZones()).not.toContain(alias);
    const table = fixture(`XYZ|Example Field|Example City|US|${alias}`);

    const start = typed(end({ date: "2027-10-04", time: "09:00" }), "XYZ", table);
    expect(start.tz).toBe(alias);

    const opened = newBookingValues("flight", plan(), undefined);
    const [part] = opened.parts as [PartValues];
    const flight = { ...part, start, end: end({ ...start, time: "11:00" }) };
    const values = { ...opened, title: "Example flight", parts: [flight] };

    // The form shows it as text, with no zone search for either end.
    const html = renderToStaticMarkup(
      createElement(PartFields, {
        type: "flight",
        part: flight,
        title: null,
        errors: {},
        isDisabled: false,
        airports: { kind: "ready", table },
        onChange: () => undefined,
        onRemove: () => undefined,
      }),
    );
    expect(html.match(/>Eastern time</g)).toHaveLength(2);
    expect(html).not.toContain('placeholder="Search"');

    const change = addBooking("flight", values, { id: uuidv7(), free: [] });
    expect(change.type === "booking.add" && change.parts[0]?.start.tz).toBe(alias);

    const slot = newBookingSlot(plan().trip.id, "flight");
    const kept = bookingDraft("flight")(
      JSON.parse(JSON.stringify(opened)),
      JSON.parse(JSON.stringify(values)),
      null,
      slot,
    );
    expect(kept?.values.parts[0]?.start.tz).toBe(alias);
  });
});

describe("the arrival date follows the departure date, by value", () => {
  test("the arrival date follows the departure date while empty or the same", () => {
    const part = (departure: string, arrival: string): PartValues => ({
      key: "1",
      number: "",
      start: end({ date: departure }),
      end: end({ date: arrival }),
    });
    const moved = (from: PartValues, date: string) => departureDateChanged(from, date);

    // Empty before the change: it follows.
    expect(moved(part("", ""), "2027-10-04").end?.date).toBe("2027-10-04");
    // The same as the departure date before the change: it follows.
    expect(moved(part("2027-10-04", "2027-10-04"), "2027-10-06").end?.date).toBe("2027-10-06");
    // Different: it stays.
    expect(moved(part("2027-10-04", "2027-10-05"), "2027-10-06").end?.date).toBe("2027-10-05");
    expect(moved(part("2027-10-04", "2027-10-05"), "2027-10-06").start.date).toBe("2027-10-06");
    // An emptied departure date changes nothing else.
    expect(moved(part("2027-10-04", "2027-10-04"), "")).toEqual(part("", "2027-10-04"));
  });
});

describe("More details", () => {
  test("More details starts open for a terminal, an address or a name that is not the airport's", () => {
    const at = (over: Partial<EndValues>) => end({ airport: "MNL", tz: MANILA, ...over });
    expect(detailsOpen(at({}), NAIA)).toBe(false);
    expect(detailsOpen(at({}), "loading")).toBe(false);
    expect(detailsOpen(at({ terminal: "3" }), NAIA)).toBe(true);
    expect(detailsOpen(at({ terminal: "3" }), "loading")).toBe(true);
    expect(detailsOpen(at({ address: "1 Example Road" }), NAIA)).toBe(true);
    expect(detailsOpen(at({ address: "1 Example Road" }), "loading")).toBe(true);
    expect(detailsOpen(at({ name: "Example Manila Airport" }), NAIA)).toBe(true);
    // Closed for the airport's own name.
    expect(detailsOpen(at({ name: NAIA }), NAIA)).toBe(false);
    // A name with no chosen airport is not the airport's.
    expect(detailsOpen(at({ airport: UNKNOWN, name: NAIA }), null)).toBe(true);
    // A name alone waits for the table, and opens when it failed.
    expect(detailsOpen(at({ name: NAIA }), "loading")).toBeNull();
    expect(detailsOpen(at({ name: NAIA }), null)).toBe(true);
  });
});

describe("the table", () => {
  test("every row is sound", () => {
    const table = airportTable(ROWS);
    const END = BookingPartInput.shape.start;
    expect(table.rows.length).toBeGreaterThanOrEqual(2000);
    expect(ROWS.split("\n")).toHaveLength(table.rows.length);
    let previous = "";
    for (const { code, name, city, country, zone } of table.rows) {
      const checked = END.safeParse({ date: "2027-10-04", tz: zone, name, airport: code });
      expect(checked.success, `${code}: ${checked.error?.message}`).toBe(true);
      expect(checked.data?.name, code).toBe(name);
      expect(OriginCode.safeParse(code).success, code).toBe(true);
      expect(city.trim(), code).not.toBe("");
      expect(country, code).toMatch(/^[A-Z]{2}$/);
      expect(code > previous, `${code} after ${previous}`).toBe(true);
      previous = code;
    }
    const zones: Record<string, string | null> = {
      MNL: MANILA,
      CEB: null,
      HND: TOKYO,
      NRT: null,
      KIX: null,
      HKG: null,
      TPE: null,
      SIN: null,
      ICN: null,
      MEL: null,
      BKK: BANGKOK,
      JFK: "America/New_York",
      BOS: "America/New_York",
    };
    for (const [code, zone] of Object.entries(zones)) {
      const row = table.byCode.get(code);
      expect(row, code).toBeDefined();
      if (zone !== null) expect(row?.zone, code).toBe(zone);
    }
    expect(table.byCode.has(UNKNOWN)).toBe(false);
  });
});
