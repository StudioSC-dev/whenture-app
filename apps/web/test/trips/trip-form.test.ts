import { describe, expect, test } from "vitest";
import {
  type CityValues,
  changeCity,
  newCity,
  withoutCity,
} from "../../src/routes/trips/trip-form.ts";

function city(name: string, startDate: string, endDate: string): CityValues {
  return { key: name, name, zone: { kind: "auto" }, startDate, endDate };
}

/** Each city's name with its first and last day. */
const dates = (cities: readonly CityValues[]) =>
  cities.map(({ name, startDate, endDate }) => [name, startDate, endDate]);

describe("a city's first day follows the city before", () => {
  test("a chosen last day fills the next city's empty first day", () => {
    const dated = changeCity([city("Tokyo", "2027-02-17", ""), city("Kyoto", "", "")], "Tokyo", {
      endDate: "2027-02-21",
    });
    expect(dates(dated)).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-21"],
      ["Kyoto", "2027-02-21", ""],
    ]);

    // Also when the earlier city's own first day is still empty, as right after "Add city".
    const added = [city("Tokyo", "", "")];
    const both = [...added, { ...newCity("Kyoto", added[0]), name: "Kyoto" }];
    expect(dates(both)).toEqual([
      ["Tokyo", "", ""],
      ["Kyoto", "", ""],
    ]);
    expect(dates(changeCity(both, "Tokyo", { endDate: "2027-02-21" }))).toEqual([
      ["Tokyo", "", "2027-02-21"],
      ["Kyoto", "2027-02-21", ""],
    ]);
  });

  test("a moved last day moves a first day that was the same", () => {
    const trip = [
      city("Tokyo", "2027-02-17", "2027-02-21"),
      city("Kyoto", "2027-02-21", "2027-02-24"),
    ];
    expect(dates(changeCity(trip, "Tokyo", { endDate: "2027-02-22" }))).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-22"],
      ["Kyoto", "2027-02-22", "2027-02-24"],
    ]);

    // Kyoto's first day typed by hand, after it was something else.
    const typed = changeCity(
      [city("Tokyo", "2027-02-17", "2027-02-21"), city("Kyoto", "2027-02-25", "2027-02-24")],
      "Kyoto",
      { startDate: "2027-02-21" },
    );
    expect(dates(typed)).toEqual(dates(trip));
    expect(dates(changeCity(typed, "Tokyo", { endDate: "2027-02-22" }))).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-22"],
      ["Kyoto", "2027-02-22", "2027-02-24"],
    ]);
  });

  test("a first day that differs stays, a gap and an overlap alike", () => {
    const gap = [
      city("Tokyo", "2027-02-17", "2027-02-21"),
      city("Kyoto", "2027-02-23", "2027-02-26"),
    ];
    expect(dates(changeCity(gap, "Tokyo", { endDate: "2027-02-22" }))).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-22"],
      ["Kyoto", "2027-02-23", "2027-02-26"],
    ]);

    const overlap = [
      city("Tokyo", "2027-02-17", "2027-02-21"),
      city("Kyoto", "2027-02-20", "2027-02-26"),
    ];
    expect(dates(changeCity(overlap, "Tokyo", { endDate: "2027-02-22" }))).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-22"],
      ["Kyoto", "2027-02-20", "2027-02-26"],
    ]);
  });

  test("a first day follows again once the two match", () => {
    const gap = [
      city("Tokyo", "2027-02-17", "2027-02-21"),
      city("Kyoto", "2027-02-23", "2027-02-26"),
    ];
    const met = changeCity(gap, "Tokyo", { endDate: "2027-02-23" });
    expect(dates(met)).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-23"],
      ["Kyoto", "2027-02-23", "2027-02-26"],
    ]);
    expect(dates(changeCity(met, "Tokyo", { endDate: "2027-02-24" }))).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-24"],
      ["Kyoto", "2027-02-24", "2027-02-26"],
    ]);
  });

  test("only the next city's first day moves", () => {
    const trip = [
      city("Tokyo", "2027-02-17", "2027-02-21"),
      city("Kyoto", "2027-02-21", "2027-02-24"),
      city("Osaka", "", "2027-02-27"),
    ];
    expect(dates(changeCity(trip, "Tokyo", { endDate: "2027-02-22" }))).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-22"],
      ["Kyoto", "2027-02-22", "2027-02-24"],
      ["Osaka", "", "2027-02-27"],
    ]);
  });

  test("an emptied last day, a first day and any other field move no other city's dates", () => {
    const trip = [
      city("Tokyo", "2027-02-17", "2027-02-21"),
      city("Kyoto", "2027-02-21", "2027-02-24"),
      city("Osaka", "2027-02-24", "2027-02-27"),
    ];
    const emptied = changeCity(trip, "Tokyo", { endDate: "" });
    expect(dates(emptied)).toEqual([
      ["Tokyo", "2027-02-17", ""],
      ["Kyoto", "2027-02-21", "2027-02-24"],
      ["Osaka", "2027-02-24", "2027-02-27"],
    ]);
    const first = changeCity(trip, "Kyoto", { startDate: "2027-02-22" });
    expect(dates(first)).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-21"],
      ["Kyoto", "2027-02-22", "2027-02-24"],
      ["Osaka", "2027-02-24", "2027-02-27"],
    ]);
    const firstEmptied = changeCity(trip, "Kyoto", { startDate: "" });
    expect(dates(firstEmptied)).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-21"],
      ["Kyoto", "", "2027-02-24"],
      ["Osaka", "2027-02-24", "2027-02-27"],
    ]);
    const renamed = changeCity(trip, "Tokyo", { name: "Yokohama" });
    expect(dates(renamed)).toEqual([
      ["Yokohama", "2027-02-17", "2027-02-21"],
      ["Kyoto", "2027-02-21", "2027-02-24"],
      ["Osaka", "2027-02-24", "2027-02-27"],
    ]);
    const zoned = changeCity(trip, "Tokyo", { zone: { kind: "picked", zone: "Asia/Seoul" } });
    expect(dates(zoned)).toEqual(dates(trip));
    // The same last day again is no change.
    const same = changeCity(
      [city("Tokyo", "2027-02-17", "2027-02-21"), city("Kyoto", "", "2027-02-24")],
      "Tokyo",
      { endDate: "2027-02-21" },
    );
    expect(dates(same)).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-21"],
      ["Kyoto", "", "2027-02-24"],
    ]);
  });

  test("a last day entered again after being emptied fills only an empty first day", () => {
    const trip = [
      city("Tokyo", "2027-02-17", "2027-02-21"),
      city("Kyoto", "2027-02-21", "2027-02-24"),
    ];
    const emptied = changeCity(trip, "Tokyo", { endDate: "" });
    expect(dates(emptied)).toEqual([
      ["Tokyo", "2027-02-17", ""],
      ["Kyoto", "2027-02-21", "2027-02-24"],
    ]);
    expect(dates(changeCity(emptied, "Tokyo", { endDate: "2027-02-22" }))).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-22"],
      ["Kyoto", "2027-02-21", "2027-02-24"],
    ]);

    const bothEmpty = changeCity(changeCity(trip, "Kyoto", { startDate: "" }), "Tokyo", {
      endDate: "",
    });
    expect(dates(bothEmpty)).toEqual([
      ["Tokyo", "2027-02-17", ""],
      ["Kyoto", "", "2027-02-24"],
    ]);
    expect(dates(changeCity(bothEmpty, "Tokyo", { endDate: "2027-02-22" }))).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-22"],
      ["Kyoto", "2027-02-22", "2027-02-24"],
    ]);
  });

  test("a removed city changes no date, and the next change looks at the new next city", () => {
    const trip = [
      city("Tokyo", "2027-02-17", "2027-02-21"),
      // A first day of its own, so a removal that copied it on would show.
      city("Kyoto", "2027-02-19", "2027-02-24"),
      city("Osaka", "2027-02-21", "2027-02-27"),
    ];
    const left = withoutCity(trip, "Kyoto");
    expect(dates(left)).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-21"],
      ["Osaka", "2027-02-21", "2027-02-27"],
    ]);
    expect(dates(changeCity(left, "Tokyo", { endDate: "2027-02-22" }))).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-22"],
      ["Osaka", "2027-02-22", "2027-02-27"],
    ]);
  });
});
