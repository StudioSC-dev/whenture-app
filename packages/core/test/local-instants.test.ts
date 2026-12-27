import { afterEach, describe, expect, it } from "vitest";
import { localInstants } from "../src/index.ts";

/* STU-932 AC4: time order, the moments a printed local time can mean. */

const ownZone = process.env.TZ;
afterEach(() => {
  if (ownZone === undefined) delete process.env.TZ;
  else process.env.TZ = ownZone;
});

const iso = (date: string, time: string, tz: string) => {
  const { earliest, latest } = localInstants(date, time, tz);
  return [new Date(earliest).toISOString(), new Date(latest).toISOString()];
};

describe("time order", () => {
  it.each([
    ["Asia/Manila", -480],
    ["America/New_York", 300],
  ])("gives the same moments when the process runs in %s", (processZone, offsetMin) => {
    process.env.TZ = processZone;
    // The process really is in that zone, so a calculation that used it would show.
    expect(new Date("2027-01-15T00:00:00Z").getTimezoneOffset()).toBe(offsetMin);

    // One moment.
    expect(iso("2027-10-04", "23:50", "Asia/Manila")).toEqual([
      "2027-10-04T15:50:00.000Z",
      "2027-10-04T15:50:00.000Z",
    ]);
    // The clock goes back over it: two.
    expect(iso("2027-11-07", "01:50", "America/New_York")).toEqual([
      "2027-11-07T05:50:00.000Z",
      "2027-11-07T06:50:00.000Z",
    ]);
    // The clock skips it: the moments the offsets before and after the jump give.
    expect(iso("2027-03-14", "02:30", "America/New_York")).toEqual([
      "2027-03-14T06:30:00.000Z",
      "2027-03-14T07:30:00.000Z",
    ]);
    // Skipped by a jump of half an hour.
    expect(iso("2027-10-03", "02:15", "Australia/Lord_Howe")).toEqual([
      "2027-10-02T15:15:00.000Z",
      "2027-10-02T15:45:00.000Z",
    ]);
  });

  it("has one moment right at the edges of a clock change", () => {
    const once = (date: string, time: string, tz: string, at: string) =>
      expect(iso(date, time, tz), `${date} ${time} ${tz}`).toEqual([at, at]);
    once("2027-03-14", "01:59", "America/New_York", "2027-03-14T06:59:00.000Z");
    once("2027-03-14", "03:00", "America/New_York", "2027-03-14T07:00:00.000Z");
    once("2027-11-07", "00:59", "America/New_York", "2027-11-07T04:59:00.000Z");
    once("2027-11-07", "02:00", "America/New_York", "2027-11-07T07:00:00.000Z");
    // The far ends of the offset range, and midnight.
    once("2027-02-17", "00:00", "Pacific/Kiritimati", "2027-02-16T10:00:00.000Z");
    once("2027-02-17", "00:00", "Pacific/Pago_Pago", "2027-02-17T11:00:00.000Z");
    once("2027-01-01", "00:00", "UTC", "2027-01-01T00:00:00.000Z");
  });

  it("spans a whole skipped day", () => {
    // Samoa had no 2011-12-30: it moved from UTC-10 to UTC+14.
    expect(iso("2011-12-30", "12:00", "Pacific/Apia")).toEqual([
      "2011-12-29T22:00:00.000Z",
      "2011-12-30T22:00:00.000Z",
    ]);
  });
});
