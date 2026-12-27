import { describe, expect, it } from "vitest";
import { FlightSchedulesError, type FlightSchedulesErrorReason } from "../index.ts";
import { FakeFlightSchedules } from "./index.ts";

const D = "2027-02-17";

describe("flight schedules port and fake", () => {
  it("the fake's flights are the ones written in the ticket, for the date asked", async () => {
    const fake = new FakeFlightSchedules();
    expect(fake.attribution).toBe("Flight data by a test source");
    expect(fake.attributionUrl).toBe("https://flights.example/");

    expect(await fake.legs("ZZ428", D)).toEqual([
      {
        departure: {
          airport: "MNL",
          airportName: "Manila Ninoy Aquino",
          date: "2027-02-17",
          time: "23:50",
          tz: "Asia/Manila",
          terminal: "3",
        },
        arrival: {
          airport: "HND",
          airportName: "Tokyo Haneda",
          date: "2027-02-18",
          time: "05:10",
          tz: "Asia/Tokyo",
          terminal: "2",
        },
      },
    ]);
    // The day after crosses a month and a year end.
    const [late] = await fake.legs("ZZ428", "2027-12-31");
    expect(late?.departure.date).toBe("2027-12-31");
    expect(late?.arrival.date).toBe("2028-01-01");

    expect(await fake.legs("ZZ500", D)).toEqual([
      {
        departure: {
          airport: "MNL",
          airportName: "Manila Ninoy Aquino",
          date: D,
          time: "09:40",
          tz: "Asia/Manila",
          terminal: "3",
        },
        arrival: {
          airport: "HKG",
          airportName: "Hong Kong Chek Lap Kok",
          date: D,
          time: "11:55",
          tz: "Asia/Hong_Kong",
          terminal: "1",
        },
      },
      {
        departure: {
          airport: "HKG",
          airportName: "Hong Kong Chek Lap Kok",
          date: D,
          time: "14:10",
          tz: "Asia/Hong_Kong",
          terminal: "1",
        },
        arrival: {
          airport: "NRT",
          airportName: "Tokyo Narita",
          date: D,
          time: "19:30",
          tz: "Asia/Tokyo",
          terminal: "2",
        },
      },
    ]);

    expect(await fake.legs("ZZ900", D)).toEqual([
      {
        departure: {
          airport: null,
          airportName: null,
          date: null,
          time: null,
          tz: null,
          terminal: null,
        },
        arrival: {
          airport: "HKG",
          airportName: "Hong Kong Chek Lap Kok",
          date: D,
          time: "13:15",
          tz: "Asia/Hong_Kong",
          terminal: "1",
        },
      },
    ]);

    for (const number of ["ZZ404", "ZZ429", "ZZ4280", "zz428"]) {
      const error = await fake.legs(number, D).catch((e: unknown) => e);
      expect(error, number).toBeInstanceOf(FlightSchedulesError);
      expect(error, number).toMatchObject({ reason: "not_found" });
    }
  });

  it.each<FlightSchedulesErrorReason>(["not_found", "unavailable", "rate_limited", "bad_request"])(
    "failWith %s makes every call throw it, and null recovers",
    async (reason) => {
      const fake = new FakeFlightSchedules();
      fake.failWith(reason);
      for (const number of ["ZZ428", "ZZ500", "ZZ900"]) {
        const error = await fake.legs(number, D).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(FlightSchedulesError);
        expect(error).toMatchObject({ reason });
      }
      fake.failWith(null);
      expect(await fake.legs("ZZ428", D)).toHaveLength(1);
    },
  );
});
