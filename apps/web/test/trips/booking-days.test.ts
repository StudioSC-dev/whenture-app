import { describe, expect, test } from "vitest";
import { bookingCards } from "../../src/routes/trips/booking-days.ts";
import {
  type Booking,
  bookingDates,
  outsideTrip,
  statusWords,
} from "../../src/routes/trips/booking-labels.ts";
import { at, booking, plan } from "./plan.ts";

const MNL = "Asia/Manila";
const TYO = "Asia/Tokyo";
const BKK = "Asia/Bangkok";

/** What a day's cards say: each card's title, then its lines. `null` is a day with no city. */
function cards(bookings: Booking[], day: string, ownZone: string | null = TYO): string[][] {
  return bookingCards(bookings, `2027-10-${day}`, ownZone).map((card) => [
    card.booking.title,
    ...card.lines.map((line) => line.text),
  ]);
}

describe("bookings land on the right days", () => {
  const night = booking("night", "flight", [
    [
      at("2027-10-04 23:50", MNL, { airport: "MNL" }),
      at("2027-10-05 05:10", TYO, { airport: "HND" }),
    ],
  ]);

  test("an overnight flight is on both days, and arrives the next day", () => {
    expect(cards([night], "04")).toEqual([
      ["night", "Departs 11:50 PM, Manila time", "Arrives 5:10 AM, next day"],
    ]);
    expect(cards([night], "05")).toEqual([
      ["night", "Departs Mon, Oct 4", "Arrives 5:10 AM, next day"],
    ]);
    expect(cards([night], "03")).toEqual([]);
    expect(cards([night], "06")).toEqual([]);
    // Only the end that is on the day stands out.
    expect(bookingCards([night], "2027-10-05", TYO)[0]?.lines.map((line) => line.today)).toEqual([
      false,
      true,
    ]);
    expect(bookingCards([night], "2027-10-05", TYO)[0]?.about).toBe("MNL to HND");
  });

  test("back over the date line is one card with both times, sorted by its departure", () => {
    const honolulu = booking("honolulu", "flight", [
      [at("2027-10-08 21:30", TYO), at("2027-10-08 09:50", "Pacific/Honolulu")],
    ]);
    const brunch = booking("brunch", "restaurant", [[at("2027-10-08 10:00", BKK)]]);
    expect(cards([honolulu, brunch], "08", BKK)).toEqual([
      ["brunch", "Starts 10:00 AM"],
      ["honolulu", "Departs 9:30 PM, Tokyo time", "Arrives 9:50 AM, Honolulu time"],
    ]);
  });

  test("an arrival can be the day before", () => {
    const west = booking("west", "flight", [
      [at("2027-10-05 00:30", TYO), at("2027-10-04 23:50", MNL)],
    ]);
    expect(cards([west], "04")).toEqual([
      ["west", "Departs Tue, Oct 5", "Arrives 11:50 PM, Manila time, the day before"],
    ]);
    expect(cards([west], "05")).toEqual([
      ["west", "Departs 12:30 AM", "Arrives 11:50 PM, Manila time, the day before"],
    ]);
  });

  test("an arrival two days later leaves the day between empty", () => {
    const train = booking("train", "train", [
      [at("2027-10-04 22:00", TYO), at("2027-10-06 08:00", TYO)],
    ]);
    expect(cards([train], "04")).toEqual([
      ["train", "Departs 10:00 PM", "Arrives 8:00 AM, 2 days later"],
    ]);
    expect(cards([train], "05")).toEqual([]);
    expect(cards([train], "06")).toEqual([
      ["train", "Departs Mon, Oct 4", "Arrives 8:00 AM, 2 days later"],
    ]);
  });

  test("two parts on one day are two cards, each sorted by its own time", () => {
    const connecting = booking("connecting", "flight", [
      [at("2027-10-05 07:00", TYO), at("2027-10-05 09:00", TYO)],
      [at("2027-10-05 14:00", TYO), at("2027-10-05 16:00", TYO)],
    ]);
    const lunch = booking("lunch", "restaurant", [[at("2027-10-05 12:00", TYO)]]);
    expect(cards([connecting, lunch], "05")).toEqual([
      ["connecting", "Departs 7:00 AM", "Arrives 9:00 AM"],
      ["lunch", "Starts 12:00 PM"],
      ["connecting", "Departs 2:00 PM", "Arrives 4:00 PM"],
    ]);
  });

  test("a hotel is on every day of the stay", () => {
    const hotel = booking("hotel", "hotel", [
      [at("2027-10-04 15:00", TYO), at("2027-10-08 11:00", TYO)],
    ]);
    const days = ["03", "04", "05", "06", "07", "08", "09"].map((day) => cards([hotel], day));
    expect(days).toEqual([
      [],
      [["hotel", "Check-in 3:00 PM"]],
      [["hotel", "Night 2 of 4"]],
      [["hotel", "Night 3 of 4"]],
      [["hotel", "Night 4 of 4"]],
      [["hotel", "Check-out 11:00 AM"]],
      [],
    ]);
  });

  test("an activity with no end is on its start date, and one with an end on both", () => {
    const onsen = booking("onsen", "activity", [[at("2027-10-05 18:00", TYO)]]);
    const hike = booking("hike", "activity", [
      [at("2027-10-05 20:00", TYO), at("2027-10-06 06:00", TYO)],
    ]);
    expect(cards([onsen, hike], "05")).toEqual([
      ["onsen", "Starts 6:00 PM"],
      ["hike", "Starts 8:00 PM", "Ends 6:00 AM, next day"],
    ]);
    expect(cards([onsen, hike], "06")).toEqual([
      ["hike", "Starts Tue, Oct 5", "Ends 6:00 AM, next day"],
    ]);
  });

  test("cards with no time come first, and ties keep the API's order", () => {
    const untimed = (id: string) => booking(id, "activity", [[at("2027-10-05", TYO)]]);
    const early = booking("early", "activity", [[at("2027-10-05 00:00", TYO)]]);
    const one = booking("one", "restaurant", [[at("2027-10-05 09:30", TYO)]]);
    const two = booking("two", "restaurant", [[at("2027-10-05 09:30", TYO)]]);
    const titles = cards([two, early, untimed("b"), one, untimed("a")], "05").map(([id]) => id);
    expect(titles).toEqual(["b", "a", "early", "two", "one"]);
    expect(cards([untimed("b")], "05")).toEqual([["b", "Starts, time not set"]]);
  });

  test("on a day with no city every time names its zone", () => {
    expect(cards([night], "04", null)).toEqual([
      ["night", "Departs 11:50 PM, Manila time", "Arrives 5:10 AM, Tokyo time, next day"],
    ]);
  });

  test("a cancelled booking is on no day, and one this app doesn't know still is", () => {
    const cancelled = { ...night, status: "cancelled" };
    expect(["04", "05"].map((day) => cards([cancelled], day))).toEqual([[], []]);
    const tour = booking("tour", "boat_tour", [[at("2027-10-05 09:00", TYO)]], {
      status: "on_hold",
    });
    expect(cards([tour], "05")).toEqual([["tour", "Starts 9:00 AM"]]);
    expect(["pending_confirm", "confirmed", "cancelled", "on_hold"].map(statusWords)).toEqual([
      "Not confirmed yet",
      "Confirmed",
      "Cancelled",
      "On hold",
    ]);
  });
});

describe("a booking on the list", () => {
  const lands = (date: string) =>
    booking("home", "flight", [[at("2027-10-12 20:00", BKK), at(`${date} 01:00`, MNL)]]);

  test("says its dates, and whether one is outside the trip's", () => {
    const { trip } = plan();
    expect(bookingDates(lands("2027-10-13"))).toBe("Oct 12 to 13, 2027");
    expect(outsideTrip(lands("2027-10-13"), trip)).toBe(true);
    expect(outsideTrip(lands("2027-10-12"), trip)).toBe(false);
    const before = booking("out", "flight", [
      [at("2027-10-03 23:50", MNL), at("2027-10-04 05:00", TYO)],
    ]);
    expect(outsideTrip(before, trip)).toBe(true);
    expect(outsideTrip(before, { ...trip, startDate: null, endDate: null })).toBe(false);
  });
});
