import { afterEach, describe, expect, test } from "vitest";
import {
  clockTime,
  dateRange,
  dayChip,
  dayDate,
  dayHeading,
  durationLabel,
  nightsBetween,
  nightsLabel,
  plainWords,
  stopCount,
  stopTime,
  zoneLabel,
} from "../../src/routes/trips/labels.ts";

const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

describe("dates read as the trip's own", () => {
  test("ranges, days and nights", () => {
    expect(dateRange("2027-10-04", "2027-10-12")).toBe("Oct 4 to 12");
    expect(dateRange("2027-10-28", "2027-11-03")).toBe("Oct 28 to Nov 3");
    expect(dateRange("2027-10-04", "2027-10-12", { year: true })).toBe("Oct 4 to 12, 2027");
    expect(dateRange("2027-10-04", "2027-10-04")).toBe("Oct 4");
    expect(dateRange("2027-12-28", "2028-01-03")).toBe("Dec 28, 2027 to Jan 3, 2028");
    expect(nightsBetween("2027-10-04", "2027-10-12")).toBe(8);
    expect(nightsBetween("2028-02-28", "2028-03-01")).toBe(2);
    expect([0, 1, 8].map(nightsLabel)).toEqual(["day trip", "1 night", "8 nights"]);
    expect(dayChip("2027-10-04")).toEqual({ weekday: "Mon", day: "4" });
    expect(dayDate("2027-10-05")).toBe("Tue, Oct 5");
    expect(dayHeading(2, "2027-10-05")).toBe("Day 2 · Tue, Oct 5");
    expect([1, 2].map(stopCount)).toEqual(["1 stop", "2 stops"]);
  });

  test("the device's zone changes nothing, on either side of the date line", () => {
    for (const tz of ["America/Los_Angeles", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      process.env.TZ = tz;
      expect(new Date(0).getTimezoneOffset(), tz).not.toBe(0);
      expect(dayHeading(1, "2027-10-04"), tz).toBe("Day 1 · Mon, Oct 4");
      // The night the clocks go back in Los Angeles.
      expect(nightsBetween("2027-11-06", "2027-11-08"), tz).toBe(2);
    }
  });
});

describe("times read as stored", () => {
  test("clock times on both sides of noon and midnight", () => {
    const shown = ["00:00", "00:05", "09:30", "12:00", "19:30", "23:59"].map(clockTime);
    expect(shown).toEqual(["12:00 AM", "12:05 AM", "9:30 AM", "12:00 PM", "7:30 PM", "11:59 PM"]);
  });

  test("a time names its zone only when it isn't the day's", () => {
    expect(stopTime("19:30", "Asia/Tokyo", "Asia/Tokyo")).toBe("7:30 PM");
    expect(stopTime("19:30", "Asia/Bangkok", "Asia/Tokyo")).toBe("7:30 PM, Bangkok time");
    expect(stopTime("19:30", "Asia/Bangkok", null)).toBe("7:30 PM, Bangkok time");
    expect(zoneLabel("America/Argentina/Buenos_Aires")).toBe("Buenos Aires time");
  });

  test("durations", () => {
    expect([45, 60, 90, 1440].map(durationLabel)).toEqual([
      "45 min",
      "1 hr",
      "1 hr 30 min",
      "24 hr",
    ]);
  });
});

test("a value this app doesn't know yet reads as plain words", () => {
  expect(plainWords("boat_tour")).toBe("Boat tour");
  expect(plainWords("planning")).toBe("Planning");
});
