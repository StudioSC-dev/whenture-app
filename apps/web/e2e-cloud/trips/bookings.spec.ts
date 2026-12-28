import type { Locator, Page } from "@playwright/test";
import { uuidv7 } from "../../src/routes/trips/ids.ts";
import {
  addPlace,
  airportField,
  airportsArrived,
  answerLookups,
  bookingCard,
  bookingCards,
  bookingsPath,
  changeIn,
  changesPath,
  chooseZone,
  endFields,
  exampleTrip,
  expect,
  expectTouchable,
  holdLookupGets,
  isAirportTable,
  isLookupGet,
  isLookupPost,
  lookupButton,
  NIGHT_FLIGHT,
  newBooking,
  newStop,
  PHONE,
  rewriteBookings,
  rewriteTrip,
  stopCard,
  tabTo,
  test,
  trackLookups,
  trackWrites,
  tripPath,
} from "./support.ts";

test.use(PHONE);

const save = (page: Page) => page.getByRole("button", { name: "Save", exact: true });
const title = (page: Page) => page.getByRole("heading", { level: 1 });
const ESTIMATE = { amountMinor: 2_000_000, currency: "PHP", basis: "per_group" } as const;
const TOKYO = "Asia/Tokyo";
const BANGKOK = "Asia/Bangkok";

interface EndText {
  date?: string;
  time?: string;
  airport?: string;
  terminal?: string;
  name?: string;
  address?: string;
}

/** Fills one end of the form's nth part. Zones are chosen apart, because each has its own name. */
async function fillEnd(page: Page, words: string, values: EndText, nth = 0): Promise<void> {
  const end = endFields(page, words, nth);
  if (values.date !== undefined) await end.getByLabel("Date").fill(values.date);
  if (values.time !== undefined) await end.getByLabel(/^Time( \(optional\))?$/).fill(values.time);
  if (values.airport !== undefined) await airportField(end).fill(values.airport);
  if (values.airport !== undefined) await airportField(end).press("Escape");
  const details = [values.terminal, values.name, values.address].some((one) => one !== undefined);
  if (details && (await addPlace(end).isVisible())) await addPlace(end).click();
  if (values.terminal !== undefined) await end.getByLabel("Terminal").fill(values.terminal);
  if (values.name !== undefined) await end.getByLabel(/name|Station/).fill(values.name);
  if (values.address !== undefined) await end.getByLabel("Address").fill(values.address);
}

/** Fills the whole flight form with AC1's night flight. */
async function fillNightFlight(page: Page): Promise<void> {
  const { number, start, end } = NIGHT_FLIGHT;
  if (!end) throw new Error("the night flight lands");
  await page.getByLabel("Flight number").fill(number ?? "");
  await airportsArrived(page);
  const text = (from: typeof start) => ({
    date: from.date,
    time: from.time ?? "",
    airport: from.airport ?? "",
    terminal: from.terminal ?? "",
    name: from.name ?? "",
    address: from.address ?? "",
  });
  await fillEnd(page, "Departure", text(start));
  await fillEnd(page, "Arrival", text(end));
}

test.describe("bookings land on the right days", () => {
  test("a flight is on both its days, above the stops, in each place's own time", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const cancelled = newBooking("Old flight");
    await device.change(id, newStop("Lunch"), newBooking("Manila to Tokyo"), cancelled, {
      type: "booking.update",
      bookingId: cancelled.id,
      status: "cancelled",
    });
    const flight = bookingCard(page, "Manila to Tokyo");

    await page.goto(`/trips/${id}?day=2027-10-04`);
    await expect(flight).toContainText("Departs 11:50 PM, Manila time");
    await expect(bookingCards(page)).toHaveCount(1);

    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(flight).toContainText("Arrives 5:10 AM, next day");
    await expect(flight).not.toContainText("time");
    await expect(bookingCards(page)).toHaveCount(1);
    const tops = await Promise.all(
      [flight, stopCard(page, "Lunch")].map(async (card) => (await card.boundingBox())?.y ?? 0),
    );
    expect(tops[0]).toBeLessThan(tops[1] ?? 0);

    await page.goto(`/trips/${id}?day=2027-10-06`);
    await expect(page.getByRole("link", { name: "Add booking" })).toBeVisible();
    await expect(bookingCards(page)).toHaveCount(0);
  });
});

test.describe("add a flight", () => {
  test("zones start empty and are asked for; then every field is stored as typed, once", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-04`);
    await page.getByRole("link", { name: "Add booking" }).click();
    await page.getByRole("link", { name: "Flight" }).click();
    await expect(title(page)).toHaveText("Add flight");
    const zones = ["Departure time zone", "Arrival time zone"].map((name) =>
      page.getByRole("combobox", { name, exact: true }),
    );
    await page.getByLabel("Title").fill("Manila to Tokyo");
    for (const zone of zones) await expect(zone).toHaveValue("");
    await save(page).click();
    for (const zone of zones) await expect(zone).toHaveAccessibleDescription("Choose a time zone");
    expect(writes).toEqual([]);

    await fillNightFlight(page);
    await expect(page.getByText("About 4 hr 20 min")).toBeVisible();
    await endFields(page, "Arrival").getByRole("button", { name: "Change" }).click();
    await chooseZone(page, "Arrival time zone", "Asia/Manila");
    await expect(page.getByText("About 5 hr 20 min")).toBeVisible();
    await chooseZone(page, "Arrival time zone", TOKYO);
    await page.getByLabel("Booked with").fill("Example Air");
    await page.getByLabel("Confirmation code").fill("TEST42");
    await page.getByLabel("Total price").fill("41,000.50");
    await page.getByLabel("Already paid").check();
    await page.getByLabel("Note").fill("Seats 32A and 32B");
    await save(page).click();

    await expect(title(page)).toHaveText("Manila to Tokyo");
    await expect(page.getByRole("status")).toHaveText("Added Manila to Tokyo");
    expect(writes).toHaveLength(1);
    expect(changeIn(writes[0]).type).toBe("booking.add");
    const [stored, ...others] = await device.bookings(id);
    expect(others).toEqual([]);
    expect(stored).toEqual({
      id: changeIn(writes[0]).id,
      bookingType: "flight",
      status: "pending_confirm",
      title: "Manila to Tokyo",
      provider: "Example Air",
      confirmationCode: "TEST42",
      note: "Seats 32A and 32B",
      parts: [NIGHT_FLIGHT],
      paid: true,
      price: { amountMinor: 4_100_050, currency: "PHP" },
      stopIds: [],
      files: [],
    });
    // Back goes to the day, not to the filled-in form.
    await page.goBack();
    await expect(bookingCard(page, "Manila to Tokyo")).toBeVisible();
  });
});

test.describe("return and connecting flights are one booking", () => {
  test("three flights are stored in order, and the middle one can be removed", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}/bookings/new?type=flight`);
    await page.getByLabel("Title").fill("There and back");
    await fillNightFlight(page);

    await page.getByRole("button", { name: "Add connection" }).click();
    const second = endFields(page, "Departure", 1);
    await expect(airportField(second)).toHaveValue("HND");
    const zone = (name: string) => page.getByRole("combobox", { name, exact: true });
    await expect(second.getByText("Tokyo time", { exact: true })).toBeVisible();
    await expect(zone("Flight 2 arrival time zone")).toHaveValue("");
    // It leaves from where the last one landed, named and all. Where it lands is still empty.
    await expect(second.getByLabel("Airport name")).toHaveValue("Example Tokyo Airport");
    await expect(addPlace(endFields(page, "Arrival", 1))).toBeVisible();
    await fillEnd(page, "Departure", { date: "2027-10-05", time: "08:00" }, 1);
    await fillEnd(page, "Arrival", { date: "2027-10-05", time: "12:00", airport: "BKK" }, 1);

    await page.getByRole("button", { name: "Add return" }).click();
    const [out, back] = [endFields(page, "Departure", 2), endFields(page, "Arrival", 2)];
    await expect(airportField(out)).toHaveValue("BKK");
    await expect(out.getByText("Bangkok time", { exact: true })).toBeVisible();
    await expect(airportField(back)).toHaveValue("MNL");
    await expect(back.getByText("Manila time", { exact: true })).toBeVisible();
    for (const end of [out, back]) await expect(end.getByLabel("Date")).toHaveValue("");
    await fillEnd(page, "Departure", { date: "2027-10-12", time: "15:00" }, 2);
    await fillEnd(page, "Arrival", { date: "2027-10-12", time: "19:20" }, 2);
    await save(page).click();
    await expect(title(page)).toHaveText("There and back");

    const [stored, ...others] = await device.bookings(id);
    expect(others).toEqual([]);
    expect(
      stored?.parts.map(({ start, end }) => [start.airport, start.date, end?.airport, end?.date]),
    ).toEqual([
      ["MNL", "2027-10-04", "HND", "2027-10-05"],
      ["HND", "2027-10-05", "BKK", "2027-10-05"],
      ["BKK", "2027-10-12", "MNL", "2027-10-12"],
    ]);

    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByRole("button", { name: "Remove flight 2" }).click();
    await save(page).click();
    await expect(page.getByRole("status")).toHaveText("Saved There and back");
    const [edited] = await device.bookings(id);
    expect(edited?.parts).toEqual([stored?.parts[0], stored?.parts[2]]);
  });
});

test.describe("the other types", () => {
  const blank = { airport: null, terminal: null };
  for (const { type, needs, parts } of [
    {
      type: "Hotel",
      needs: async (page: Page) => {
        await fillEnd(page, "Check-in", { name: "Example Hotel", address: "3 Example Street" });
        await fillEnd(page, "Check-out", { date: "2027-10-11" });
      },
      parts: {
        start: { time: null, name: "Example Hotel", address: "3 Example Street" },
        end: { date: "2027-10-11", time: null, tz: BANGKOK, name: null, address: null, ...blank },
      },
    },
    {
      type: "Restaurant",
      needs: async (page: Page) => {
        await save(page).click();
        await expect(
          endFields(page, "Start").getByLabel("Time", { exact: true }),
        ).toHaveAccessibleDescription("Enter the time");
        await fillEnd(page, "Start", { time: "19:30", name: "Example Kitchen" });
      },
      parts: { start: { time: "19:30", name: "Example Kitchen", address: null }, end: null },
    },
    {
      type: "Activity",
      needs: async (page: Page) => {
        await fillEnd(page, "Start", { time: "09:00" });
        await page.getByRole("button", { name: "Add an end" }).click();
        await fillEnd(page, "End", { time: "12:30", name: "Example Pier" });
      },
      parts: {
        start: { time: "09:00", name: null, address: null },
        end: {
          date: "2027-10-09",
          time: "12:30",
          tz: BANGKOK,
          name: "Example Pier",
          address: null,
          ...blank,
        },
      },
    },
    {
      type: "Other",
      needs: async () => {},
      parts: { start: { time: null, name: null, address: null }, end: null },
    },
  ]) {
    test(`${type}: starts on the Bangkok day, and reads back as typed`, async ({
      page,
      device,
    }) => {
      const id = await device.create(exampleTrip());
      const writes = trackWrites(page);
      await page.goto(`/trips/${id}?day=2027-10-09`);
      await page.getByRole("link", { name: "Add booking" }).click();
      await page.getByRole("link", { name: type, exact: true }).click();
      await page.getByLabel("Title").fill(`A test ${type}`);
      await needs(page);
      await save(page).click();
      await expect(title(page)).toHaveText(`A test ${type}`);
      expect(writes).toHaveLength(1);
      expect(await device.bookings(id)).toEqual([
        expect.objectContaining({
          bookingType: type.toLowerCase(),
          title: `A test ${type}`,
          parts: [
            {
              number: null,
              start: { date: "2027-10-09", tz: BANGKOK, ...blank, ...parts.start },
              end: parts.end,
            },
          ],
        }),
      ]);
    });
  }

  test("Hotel: the check-out shows only its date and time, unless it has its own place", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const start = { date: "2027-10-08", tz: BANGKOK, name: "Example Hotel" };
    const annex = { date: "2027-10-11", tz: TOKYO, name: "Example Annex", address: "4 Example St" };
    const plain = newBooking("Plain hotel", {
      bookingType: "hotel",
      parts: [{ start, end: { date: "2027-10-11", tz: BANGKOK } }],
    });
    const odd = newBooking("Odd hotel", { bookingType: "hotel", parts: [{ start, end: annex }] });
    await device.change(id, plain, odd);
    const writes = trackWrites(page);
    const inputs = endFields(page, "Check-out").locator("input");
    const zone = page.getByRole("combobox", { name: "Check-out time zone", exact: true });
    const open = async (bookingId: string) => {
      await page.goto(`/trips/${id}/bookings/${bookingId}/edit`);
      await expect(save(page)).toBeVisible();
    };
    const read = async (title: string) =>
      (await device.bookings(id)).find((booking) => booking.title === title)?.parts[0];

    await page.goto(`/trips/${id}/bookings/new?type=hotel&day=2027-10-08`);
    await expect(save(page)).toBeVisible();
    await expect(inputs).toHaveCount(2);

    // Saved untouched, each sends nothing.
    await open(odd.id);
    await expect(inputs).toHaveCount(5);
    await expect(zone).toHaveValue(TOKYO);
    await save(page).click();
    await expect(title(page)).toHaveText("Odd hotel");
    await open(plain.id);
    await expect(inputs).toHaveCount(2);
    await save(page).click();
    await expect(title(page)).toHaveText("Plain hotel");
    expect(writes).toEqual([]);

    await open(plain.id);
    await chooseZone(page, "Check-in time zone", TOKYO);
    await save(page).click();
    await expect(page.getByRole("status")).toHaveText("Saved Plain hotel");
    expect(await read("Plain hotel")).toMatchObject({
      start: { tz: TOKYO, name: "Example Hotel" },
      end: { date: "2027-10-11", tz: TOKYO, name: null },
    });

    await open(odd.id);
    await chooseZone(page, "Check-in time zone", "Asia/Manila");
    await endFields(page, "Check-out").getByLabel("Address").fill("5 Example St");
    await save(page).click();
    await expect(page.getByRole("status")).toHaveText("Saved Odd hotel");
    expect(await read("Odd hotel")).toMatchObject({
      start: { tz: "Asia/Manila" },
      end: { tz: TOKYO, name: "Example Annex", address: "5 Example St" },
    });
  });

  test("Train: its zones start empty, and it reads back as typed", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}/bookings/new?type=train&day=2027-10-09`);
    await page.getByLabel("Title").fill("Night train");
    for (const name of ["Departure time zone", "Arrival time zone"]) {
      await expect(page.getByRole("combobox", { name, exact: true })).toHaveValue("");
      await chooseZone(page, name, BANGKOK);
    }
    await page.getByLabel("Train number").fill("9");
    await fillEnd(page, "Departure", {
      date: "2027-10-09",
      time: "18:10",
      name: "Example Central",
      terminal: "Platform 2",
    });
    await fillEnd(page, "Arrival", { date: "2027-10-10", time: "07:15", name: "Example North" });
    await save(page).click();
    await expect(title(page)).toHaveText("Night train");
    const end = { tz: BANGKOK, airport: null, address: null };
    expect((await device.bookings(id))[0]).toMatchObject({
      bookingType: "train",
      parts: [
        {
          number: "9",
          start: {
            ...end,
            date: "2027-10-09",
            time: "18:10",
            name: "Example Central",
            terminal: "Platform 2",
          },
          end: {
            ...end,
            date: "2027-10-10",
            time: "07:15",
            name: "Example North",
            terminal: null,
          },
        },
      ],
    });
  });

  test("from the list, and with a day outside the trip, the date and zone start empty", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const empty = async () => {
      await expect(endFields(page, "Check-in").getByLabel("Date")).toHaveValue("");
      await expect(page.getByRole("combobox", { name: "Check-in time zone" })).toHaveValue("");
    };
    await page.goto(`/trips/${id}/bookings`);
    await page.getByRole("link", { name: "Add booking" }).click();
    await page.getByRole("link", { name: "Hotel" }).click();
    await empty();
    await page.goto(`/trips/${id}/bookings/new?type=hotel&day=2027-10-20`);
    await empty();
  });
});

test.describe("mistakes are caught on the field", () => {
  test("a flight across the repeated hour saves, and shows no duration", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}/bookings/new?type=flight`);
    await page.getByLabel("Title").fill("Over the clock change");
    await airportsArrived(page);
    await fillEnd(page, "Departure", { date: "2027-11-07", time: "01:50", airport: "JFK" });
    await fillEnd(page, "Arrival", { date: "2027-11-07", time: "01:20", airport: "BOS" });
    await expect(page.getByText(/^About/)).toHaveCount(0);
    await save(page).click();
    await expect(title(page)).toHaveText("Over the clock change");
    expect(await device.bookings(id)).toHaveLength(1);
  });

  test("each mistake has its message on its field, and nothing is sent", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}/bookings/new?type=flight`);
    await page.getByLabel("Title").fill("t".repeat(201));
    await airportsArrived(page);
    await fillEnd(page, "Departure", { date: "2027-10-04", time: "14:30", airport: "MNL" });
    await fillEnd(page, "Arrival", { date: "2027-10-04", time: "15:30" });
    await chooseZone(page, "Arrival time zone", TOKYO);
    await save(page).click();
    const arrival = endFields(page, "Arrival");
    await expect(page.getByLabel("Title")).toHaveAccessibleDescription(
      "Keep the title to 200 characters",
    );
    await expect(page.getByLabel("Title")).toBeFocused();
    await expect(airportField(arrival)).toHaveAccessibleDescription(/3-letter code/);
    await expect(arrival.getByLabel("Time", { exact: true })).toHaveAccessibleDescription(
      /Arrival must be after departure/,
    );
    // Correcting the other end takes the message away too.
    await fillEnd(page, "Departure", { time: "10:30" });
    await expect(arrival.getByLabel("Time", { exact: true })).toHaveAccessibleDescription("");

    await page.goto(`/trips/${id}/bookings/new?type=hotel&day=2027-10-05`);
    await page.getByLabel("Title").fill("Example Hotel");
    await fillEnd(page, "Check-out", { date: "2027-10-05" });
    await save(page).click();
    await expect(endFields(page, "Check-out").getByLabel("Date")).toHaveAccessibleDescription(
      "Check-out must be after the check-in day",
    );
    expect(writes).toEqual([]);
  });

  test("half a time is refused, not dropped", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}/bookings/new?type=other&day=2027-10-05`);
    await page.getByLabel("Title").fill("Rail pass");
    const time = endFields(page, "Start").getByLabel("Time (optional)");
    await time.focus();
    await page.keyboard.type("07");
    await expect(time).toHaveValue("");
    await save(page).click();
    await expect(time).toHaveAccessibleDescription("Enter the whole time, or delete all of it");
    expect(writes).toEqual([]);
  });
});

test.describe("prices are exact", () => {
  test("a price is sent as whole minor units, and emptying it sends null", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}/bookings/new?type=other&day=2027-10-05`);
    await page.getByLabel("Title").fill("Rail pass");
    const price = page.getByLabel("Total price");
    await price.fill("1,23.00");
    await save(page).click();
    await expect(price).toHaveAccessibleDescription(/Enter an amount/);
    expect(writes).toEqual([]);
    await price.fill("1,234.50");
    await save(page).click();
    await expect(page.getByText("PHP 1,234.50")).toBeVisible();
    expect(writes[0]?.body).toContain('"price":{"amountMinor":123450,"currency":"PHP"}');

    await page.getByRole("button", { name: "Edit" }).click();
    await expect(price).toHaveValue("1,234.50");
    await price.fill("");
    await save(page).click();
    await expect(page.getByText("Not entered")).toBeVisible();
    expect(changeIn(writes[1])).toEqual({
      type: "booking.update",
      bookingId: changeIn(writes[0]).id,
      price: null,
    });
    expect((await device.bookings(id))[0]?.price).toBeNull();
  });
});

test.describe("confirm, cancel, restore, remove", () => {
  test("each is one change, and cancelling frees the stop for good", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const landing = newStop("Landing", { kind: "flight" });
    const flight = newBooking("Manila to Tokyo", { stopIds: [landing.id] });
    await device.change(id, landing, flight);
    const writes = trackWrites(page);
    const address = `/trips/${id}/bookings/${flight.id}`;
    const main = page.getByRole("main");
    const stored = async () => (await device.bookings(id))[0];
    const update = { type: "booking.update", bookingId: flight.id };

    await page.goto(address);
    await expect(main).toContainText("Not confirmed yet");
    await expect(main).toContainText("Landing, Tue, Oct 5");
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByRole("status")).toHaveText("Confirmed Manila to Tokyo");
    await expect(main).not.toContainText("Not confirmed yet");
    await expect(page.getByRole("button", { name: "Confirm" })).toHaveCount(0);
    expect(writes.map(changeIn)).toEqual([{ ...update, status: "confirmed" }]);
    expect(await stored()).toMatchObject({ status: "confirmed", stopIds: [landing.id] });

    // Leaving either question sends nothing.
    for (const name of ["Cancel booking", "Remove"]) {
      await page.getByRole("button", { name, exact: true }).click();
      const question = page.getByRole("dialog");
      await expect(question).toContainText("Nothing is cancelled with the provider.");
      await question.getByRole("button", { name: "Keep it" }).click();
      await expect(question).toHaveCount(0);
    }
    expect(writes).toHaveLength(1);

    await page.getByRole("button", { name: "Cancel booking" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel booking" }).click();
    await expect(page.getByRole("status")).toHaveText("Cancelled Manila to Tokyo");
    await expect(main.getByRole("button")).toHaveText(["Remove", "Restore"]);
    expect(changeIn(writes[1])).toEqual({ ...update, status: "cancelled" });
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(stopCard(page, "Landing")).toBeVisible();
    await expect(stopCard(page, "Landing")).not.toContainText("Booked");
    await expect(bookingCards(page)).toHaveCount(0);
    await page.getByRole("link", { name: "All bookings" }).click();
    await expect(bookingCard(page, "Manila to Tokyo")).toContainText("Cancelled");

    await bookingCard(page, "Manila to Tokyo").click();
    await page.getByRole("button", { name: "Restore" }).click();
    await expect(page.getByText("Choose its planned stops again")).toBeVisible();
    expect(changeIn(writes[2])).toEqual({ ...update, status: "pending_confirm" });
    expect(await stored()).toMatchObject({ status: "pending_confirm", stopIds: [] });
    expect((await device.read(id)).stops[0]?.bookingId).toBeNull();

    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByLabel("Landing").check();
    await save(page).click();
    await expect(main).toContainText("Landing, Tue, Oct 5");
    expect((await device.read(id)).stops[0]?.bookingId).toBe(flight.id);

    await page.getByRole("button", { name: "Remove" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await expect(page.getByText("No bookings yet")).toBeVisible();
    await expect(page.getByRole("status")).toHaveText("Removed Manila to Tokyo");
    expect(writes).toHaveLength(5);
    await page.reload();
    await expect(page.getByText("No bookings yet")).toBeVisible();
    expect((await device.read(id)).stops[0]?.bookingId).toBeNull();
  });

  test("Escape leaves a question too, and sends nothing", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking("Manila to Tokyo");
    await device.change(id, flight);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}/bookings/${flight.id}`);
    for (const name of ["Cancel booking", "Remove"]) {
      await page.getByRole("button", { name, exact: true }).click();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
    }
    expect(writes).toEqual([]);
  });
});

test.describe("a correction sends only what changed", () => {
  test("a new code goes alone, and another device's title survives", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const landing = newStop("Landing");
    const flight = newBooking("Manila to Tokyo", { stopIds: [landing.id] });
    await device.change(id, landing, flight);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}/bookings/${flight.id}/edit`);
    await page.getByLabel("Confirmation code").fill("TEST42");
    await device.change(id, {
      type: "booking.update",
      bookingId: flight.id,
      title: "Manila to Tokyo, for two",
    });
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo, for two");
    expect(writes.map(changeIn)).toEqual([
      { type: "booking.update", bookingId: flight.id, confirmationCode: "TEST42" },
    ]);
    expect((await device.bookings(id))[0]).toMatchObject({
      title: "Manila to Tokyo, for two",
      confirmationCode: "TEST42",
      stopIds: [landing.id],
    });

    await page.getByRole("button", { name: "Edit" }).click();
    const status = page.getByLabel("Status");
    await expect(status.locator("option")).toHaveText(["Not confirmed yet", "Confirmed"]);
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo, for two");
    expect(writes).toHaveLength(1);
  });

  test("a booking with a file opens and is edited, and nothing is sent about the file", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking("Manila to Tokyo");
    await device.change(id, flight);
    const file = {
      id: uuidv7(),
      name: "e-ticket.pdf",
      contentType: "application/pdf",
      sizeBytes: 48_213,
      addedAt: "2027-09-01T08:00:00.000Z",
    };
    let read = 0;
    await rewriteBookings(page, id, ([stored]) => {
      if (!stored) throw new Error("one booking");
      stored.files = [file];
      read++;
    });
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}/bookings/${flight.id}`);
    await expect(title(page)).toHaveText("Manila to Tokyo");
    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByLabel("Confirmation code").fill("TEST42");
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    await expect(page.getByText("TEST42", { exact: true })).toBeVisible();
    expect(read).toBeGreaterThan(1);
    expect(writes.map(({ json }) => json)).toEqual([
      { changes: [{ type: "booking.update", bookingId: flight.id, confirmationCode: "TEST42" }] },
    ]);
    expect((await device.bookings(id))[0]?.confirmationCode).toBe("TEST42");
  });

  test("a zone typed in full is picked at once, and any other text goes back", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking("Manila to Tokyo");
    await device.change(id, flight);
    const writes = trackWrites(page);
    const arrival = page.getByRole("combobox", { name: "Arrival time zone", exact: true });
    const edit = async () => {
      await page.goto(`/trips/${id}/bookings/${flight.id}/edit`);
      await airportsArrived(page);
      await endFields(page, "Arrival").getByRole("button", { name: "Change" }).click();
      await expect(arrival).toHaveValue(TOKYO);
    };
    const pressEscape = () => page.keyboard.press("Escape");
    const leave = () => page.locator("h1").click();
    // An open list hides the rest of the page from roles, not from a finger.
    const submit = page.locator('button[type="submit"]');

    for (const [typed, away] of [
      ["Asia/Man", leave],
      ["Manila", pressEscape],
      ["nowhere", leave],
    ] as const) {
      await edit();
      await arrival.fill(typed);
      await away();
      await expect(arrival, typed).toHaveValue(TOKYO);
      await submit.click();
      await expect(title(page)).toHaveText("Manila to Tokyo");
    }
    expect(writes).toEqual([]);

    // Whatever comes after it, the field shows the zone that is saved.
    const saves = async (zone: string, act: () => Promise<void>) => {
      await device.change(id, {
        type: "booking.update",
        bookingId: flight.id,
        parts: flight.parts,
      });
      await edit();
      const before = writes.length;
      await act();
      await expect(arrival).toHaveValue(zone);
      await submit.tap();
      await expect(title(page)).toHaveText("Manila to Tokyo");
      expect(writes).toHaveLength(before + 1);
      expect((await device.bookings(id))[0]?.parts[0]?.end?.tz).toBe(zone);
    };
    await saves("Asia/Manila", () => arrival.fill("asia/manila"));
    await saves("Asia/Manila", async () => {
      await arrival.fill("Asia/Manila");
      await pressEscape();
      await leave();
    });
    // The name of one zone can start another's.
    await saves("America/Bahia_Banderas", async () => {
      await arrival.fill("america/bahia");
      await expect(arrival).toHaveValue("America/Bahia");
      await arrival.fill("America/Bahia Banderas");
    });
    // On an iPhone a tap doesn't take focus away from the field.
    await saves("Asia/Manila", async () => {
      await page.evaluate(() => {
        document.addEventListener("mousedown", (event) => event.preventDefault(), true);
      });
      await arrival.fill("Asia/Manila");
    });
  });

  test("a type and status the app doesn't know read as plain words and aren't sent", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const tour = newBooking("River tour", {
      bookingType: "activity",
      parts: [{ start: { date: "2027-10-05", time: "10:00", tz: TOKYO } }],
    });
    await device.change(id, tour);
    await rewriteBookings(page, id, (bookings) => {
      for (const one of bookings)
        Object.assign(one, { bookingType: "boat_tour", status: "on_hold" });
    });
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}/bookings/${tour.id}`);
    const main = page.getByRole("main");
    await expect(main).toContainText("Boat tour");
    await expect(main).toContainText("On hold");
    await page.getByRole("button", { name: "Edit" }).click();
    await expect(main).toContainText("Tue, Oct 5, 2027");
    await expect(page.locator("input[type=date]")).toHaveCount(0);
    await expect(page.getByLabel("Status").locator("option:checked")).toHaveText("On hold");
    await page.getByLabel("Title").fill("Evening river tour");
    await save(page).click();
    await expect(title(page)).toHaveText("Evening river tour");
    expect(writes.map(changeIn)).toEqual([
      { type: "booking.update", bookingId: tour.id, title: "Evening river tour" },
    ]);
    expect((await device.bookings(id))[0]).toMatchObject({
      bookingType: "activity",
      status: "pending_confirm",
    });
  });

  test("a price in another currency is left alone by a new title", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const price = { amountMinor: 120_000, currency: "JPY" };
    const flight = newBooking("Manila to Tokyo", { price });
    await device.change(id, flight);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}/bookings/${flight.id}/edit`);
    await expect(page.getByLabel("Total price")).toHaveValue("120,000");
    await expect(page.getByLabel("Currency")).toHaveValue("JPY");
    await page.getByLabel("Title").fill("Tokyo flight");
    await save(page).click();
    await expect(title(page)).toHaveText("Tokyo flight");
    expect(changeIn(writes[0])).toEqual({
      type: "booking.update",
      bookingId: flight.id,
      title: "Tokyo flight",
    });
    expect((await device.bookings(id))[0]?.price).toEqual(price);
  });

  test("Booking not found shows only after a read that worked", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking("Manila to Tokyo");
    await device.change(id, flight);
    const address = `/trips/${id}/bookings/${flight.id}`;
    await page.goto(address);
    await expect(title(page)).toHaveText("Manila to Tokyo");
    await device.change(id, { type: "booking.remove", bookingId: flight.id });
    for (const at of [address, `${address}/edit`, `/trips/${id}/bookings/not-a-booking`]) {
      await page.goto(at);
      await expect(title(page), at).toHaveText("Booking not found");
    }
    await page.getByRole("link", { name: "Go to all bookings" }).click();
    await expect(title(page)).toHaveText("All bookings");

    await page.route(bookingsPath(id), (route) => route.abort());
    for (const at of [address, `${address}/edit`]) {
      await page.goto(at);
      await expect(page.getByRole("alert")).toContainText("Bookings could not be loaded.");
      await expect(page.getByText("Booking not found"), at).toHaveCount(0);
    }
    // Also when the list this phone still has doesn't hold the booking.
    await page.unrouteAll();
    await page.goto(`/trips/${id}/bookings`);
    await expect(page.getByText("No bookings yet")).toBeVisible();
    const added = newBooking("Another flight");
    await device.change(id, added);
    await page.route(bookingsPath(id), (route) => route.abort());
    await page.evaluate((to) => {
      window.history.pushState({}, "", to);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, `/trips/${id}/bookings/${added.id}`);
    await expect(page.getByRole("button", { name: "Refresh" })).toBeVisible();
    // The trip's own read has to end too: until then the booking may still be on its way.
    await expect(page.getByText("Loading your booking")).toHaveCount(0);
    await expect(page.getByText("Booking not found")).toHaveCount(0);
  });

  test("an edit address whose booking can't be read says so, with a retry and a way back", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}/bookings`);
    await expect(page.getByText("No bookings yet")).toBeVisible();
    const added = newBooking("Another flight");
    await device.change(id, added);
    const openEdit = () =>
      page.evaluate((to) => {
        window.history.pushState({}, "", to);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, `/trips/${id}/bookings/${added.id}/edit`);
    const failed = page.getByRole("alert").filter({ hasText: "Bookings could not be loaded." });
    const retry = page.getByRole("button", { name: "Try again" });

    let aborted = 0;
    await page.route(bookingsPath(id), (route) => {
      aborted++;
      return route.abort();
    });
    await openEdit();
    // A failed load is tried twice more, after 1 and 3 seconds, before the error shows.
    await expect(failed).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("Loading your booking")).toHaveCount(0);
    await page.getByRole("link", { name: "Go to all bookings" }).click();
    await expect(title(page)).toHaveText("All bookings");

    await openEdit();
    // The screen reads again when it opens, with its own two automatic tries.
    await expect(retry).toBeVisible({ timeout: 10_000 });
    const before = aborted;
    await retry.click();
    // Try again sends a read, and its two automatic tries end before the error shows again;
    // until then one of them could load the booking.
    await expect.poll(() => aborted - before, { timeout: 10_000 }).toBe(3);
    await expect(failed).toBeVisible();
    await page.unrouteAll({ behavior: "wait" });
    await retry.click();
    await expect(page.getByLabel("Title")).toHaveValue("Another flight");
  });
});

test.describe("a booking replaces the planned estimate", () => {
  test("the form points out the estimate, and the saved booking replaces it once", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const landing = newStop("Flight to Tokyo", {
      date: "2027-10-04",
      kind: "flight",
      costInput: ESTIMATE,
      fixedStartLocal: "23:50",
      tz: "Asia/Manila",
    });
    await device.change(id, landing);
    const before = (await device.read(id)).stops[0];
    await page.goto(`/trips/${id}/bookings/new?type=flight`);
    await page.getByLabel("Title").fill("Manila to Tokyo");
    await fillNightFlight(page);
    const message = page.getByText(
      "If confirmed, this price may count alongside the estimate of Flight to Tokyo. Choose it if this booking covers it.",
    );
    await expect(message).toHaveCount(0);
    await page.getByLabel("Total price").fill("41,000.00");
    await expect(message).toBeVisible();
    await page.getByLabel("Flight to Tokyo").check();
    await expect(message).toHaveCount(0);
    await page.getByLabel("Status").selectOption("Confirmed");
    await save(page).click();
    await expect(page.getByRole("status")).toHaveText("Added Manila to Tokyo");
    expect(await device.projected(id)).toBe(4_100_000);

    await page.goto(`/trips/${id}?day=2027-10-04`);
    await page.getByRole("link", { name: "Booked, Flight to Tokyo" }).click();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    const [booking] = await device.bookings(id);
    expect(new URL(page.url()).pathname).toBe(`/trips/${id}/bookings/${booking?.id}`);
    const after = (await device.read(id)).stops[0];
    expect(after).toEqual({ ...before, bookingId: booking?.id, version: after?.version });

    // Covered now, so another booking can't choose it.
    await page.goto(`/trips/${id}/bookings/new?type=flight`);
    await expect(page.getByText("No planned stops to choose from")).toBeVisible();
    await expect(page.getByLabel("Flight to Tokyo")).toHaveCount(0);
  });

  test("a matching stop with no day is not pointed out", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await device.change(
      id,
      newStop("Someday flight", { date: null, kind: "flight", costInput: ESTIMATE }),
    );
    await page.goto(`/trips/${id}/bookings/new?type=flight`);
    await page.getByLabel("Total price").fill("41,000");
    await expect(page.getByLabel("Someday flight")).toBeVisible();
    await expect(page.getByText("may count alongside")).toHaveCount(0);
  });

  test("a 21st stop is refused at the list and isn't chosen", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const stops = Array.from({ length: 21 }, (_, i) => newStop(`Stop ${i + 1}.`));
    await device.change(id, ...stops);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}/bookings/new?type=other&day=2027-10-05`);
    await page.getByLabel("Title").fill("Rail pass");
    for (const { title: name } of stops.slice(0, 20)) await page.getByLabel(name).check();
    const last = page.getByLabel("Stop 21.");
    const message = page.getByText("A booking can cover up to 20 stops");
    await expect(message).toHaveCount(0);
    await last.click();
    await expect(message).toBeVisible();
    await expect(last).not.toBeChecked();
    await expect(last).toHaveAccessibleDescription(/up to 20 stops/);
    await save(page).click();
    await expect(title(page)).toHaveText("Rail pass");
    expect(changeIn(writes[0]).stopIds).toHaveLength(20);
    expect(changeIn(writes[0]).stopIds).not.toContain(stops[20]?.id);
  });
});

test.describe("the list, saving and roles", () => {
  const home = (name: string, lands: string) =>
    newBooking(name, {
      parts: [
        {
          start: { date: "2027-10-12", time: "14:00", tz: BANGKOK, airport: "BKK" },
          end: { date: lands, time: "18:30", tz: "Asia/Manila", airport: "MNL" },
        },
      ],
    });

  test("every booking in the API's order, with its status, and which are outside the trip", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}`);
    await page.getByRole("link", { name: "All bookings" }).click();
    await expect(page.getByText("No bookings yet")).toBeVisible();
    await expect(title(page)).toBeFocused();

    const cancelled = newBooking("Cancelled flight");
    await device.change(
      id,
      home("Lands on the 13th", "2027-10-13"),
      home("Lands on the 12th", "2027-10-12"),
      newBooking("Confirmed flight", { status: "confirmed" }),
      cancelled,
      { type: "booking.update", bookingId: cancelled.id, status: "cancelled" },
    );
    await page.reload();
    await expect(bookingCards(page)).toHaveCount(4);
    const order = (await device.bookings(id)).map((booking) => booking.title);
    expect(await bookingCards(page).getByRole("heading").allTextContents()).toEqual(order);
    await expect(bookingCard(page, "Cancelled flight")).toContainText("Cancelled");
    await expect(bookingCard(page, "Confirmed flight")).toContainText("Confirmed");
    const late = bookingCard(page, "Lands on the 13th");
    await expect(late).toContainText("Not confirmed yet");
    await expect(late).toContainText("Outside your trip dates");
    await expect(bookingCard(page, "Lands on the 12th")).not.toContainText("Outside");
  });

  test("a failed read never says there are none, and the plan still shows", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await device.change(id, newStop("Lunch"), newBooking("Manila to Tokyo"));
    await page.route(bookingsPath(id), (route) => route.fulfill({ status: 500, body: "{}" }));
    await page.goto(`/trips/${id}/bookings`);
    await expect(page.getByRole("alert")).toContainText("Bookings could not be loaded.");
    await expect(page.getByText("No bookings yet")).toHaveCount(0);
    await page.unrouteAll();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(bookingCards(page)).toHaveCount(1);

    await page.route(bookingsPath(id), (route) => route.abort());
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(page.getByRole("alert")).toContainText("Bookings could not be loaded.");
    await expect(stopCard(page, "Lunch")).toBeVisible();
    await page.unrouteAll();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(bookingCard(page, "Manila to Tokyo")).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("an empty list stops saying so when a later read fails", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const empty = page.getByText("No bookings yet");
    const refresh = page.getByRole("button", { name: "Refresh" });
    const comeBack = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await page.goto(`/trips/${id}/bookings`);
    await expect(empty).toBeVisible();
    await page.route(bookingsPath(id), (route) => route.abort());
    await comeBack();
    await expect(refresh).toBeVisible();
    await expect(empty).toHaveCount(0);
    await page.unrouteAll({ behavior: "wait" });
    await refresh.click();
    await expect(empty).toBeVisible();
    await expect(refresh).toHaveCount(0);

    // The bookings were read here, and only the trip wasn't.
    await page.route(tripPath(id), (route) => route.abort());
    await comeBack();
    await expect(refresh).toBeVisible();
    await expect(empty).toBeVisible();
  });

  test("a co-admin can edit; any other role opens each booking with no controls", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking("Manila to Tokyo", { confirmationCode: "TEST42" });
    await device.change(id, flight);
    const as = async (role: string) => {
      await page.unrouteAll({ behavior: "wait" });
      await rewriteTrip(page, id, (plan) => {
        plan.trip.role = role;
      });
    };
    const list = `/trips/${id}/bookings`;
    const path = () => new URL(page.url()).pathname;
    await as("co_admin");
    await page.goto(`${list}/${flight.id}`);
    await page.getByRole("button", { name: "Edit" }).click();
    await expect(save(page)).toBeVisible();

    const controls = page.getByRole("main").locator("button, input, select, textarea");
    for (const role of ["traveler", "viewer", "guest"]) {
      await as(role);
      await page.goto(`/trips/${id}?day=2027-10-04`);
      await expect(bookingCard(page, "Manila to Tokyo")).toBeVisible();
      await expect(page.getByRole("link", { name: "Add booking" }), role).toHaveCount(0);
      await page.goto(list);
      await bookingCard(page, "Manila to Tokyo").click();
      await expect(page.getByText("TEST42")).toBeVisible();
      await expect(controls, role).toHaveCount(0);
      await page.goto(`${list}/${flight.id}/edit`);
      await expect(page.getByText("TEST42")).toBeVisible();
      await expect(controls, role).toHaveCount(0);
      expect(path()).toBe(`${list}/${flight.id}`);
      for (const search of ["", "?type=flight"]) {
        await page.goto(`${list}/new${search}`);
        await expect(title(page)).toHaveText("All bookings");
        await expect(page.getByRole("link", { name: "Add booking" }), role).toHaveCount(0);
        await expect(controls, role).toHaveCount(0);
        expect(path()).toBe(list);
      }
    }
  });

  test("losing the editing role closes an open form or question, and says why", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking("Manila to Tokyo");
    await device.change(id, flight);
    const lose = async () => {
      await rewriteTrip(page, id, (plan) => {
        plan.trip.role = "viewer";
      });
      await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
      await expect(page.getByRole("status")).toHaveText(
        "Your role on this trip no longer allows changes",
      );
      await expect(page.getByRole("main").locator("button, input")).toHaveCount(0);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(title(page)).toHaveText("Manila to Tokyo");
      await page.unrouteAll();
    };
    await page.goto(`/trips/${id}/bookings/${flight.id}/edit`);
    await page.getByLabel("Title").fill("Typed");
    await lose();
    await page.reload();
    await page.getByRole("button", { name: "Cancel booking" }).click();
    await lose();
  });

  test("the edit address of a cancelled booking shows the booking", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking("Manila to Tokyo");
    await device.change(id, flight, {
      type: "booking.update",
      bookingId: flight.id,
      status: "cancelled",
    });
    await page.goto(`/trips/${id}/bookings/${flight.id}/edit`);
    await expect(page.getByRole("button", { name: "Restore" })).toBeVisible();
    await expect(page.locator("input")).toHaveCount(0);
  });

  test("an unknown trip says Trip not found, with a link back", async ({
    page,
    device: _signedIn,
  }) => {
    await page.goto(`/trips/${exampleTrip().id}/bookings`);
    await expect(title(page)).toHaveText("Trip not found");
    await page.getByRole("link", { name: "Go to your trips" }).click();
    await expect(title(page)).toHaveText("Your trips");
  });
});

test.describe("flight airports", () => {
  const NAIA = "Ninoy Aquino International Airport";
  const HANEDA = "Tokyo International Airport";
  const MANILA = "Asia/Manila";
  /** Absent from the table (airports.test.ts checks it). */
  const UNKNOWN = "QQQ";
  const from = (page: Page) => endFields(page, "Departure");
  const to = (page: Page) => endFields(page, "Arrival");
  const zoneField = (page: Page, words: string) =>
    page.getByRole("combobox", { name: `${words} time zone`, exact: true });
  /** The line under an airport field that names the chosen airport. */
  const named = (end: Locator, line: string) => end.locator("p", { hasText: line });
  const said = (page: Page) => page.locator("[data-airport-said]");

  /** A new flight form with its title, dates and times, and the table here unless told otherwise. */
  async function newFlight(page: Page, tripId: string, wait = true): Promise<void> {
    await page.goto(`/trips/${tripId}/bookings/new?type=flight`);
    await page.getByLabel("Title").fill("Manila to Tokyo");
    if (wait) await airportsArrived(page);
    await fillEnd(page, "Departure", { date: "2027-10-04", time: "23:50" });
    await fillEnd(page, "Arrival", { date: "2027-10-05", time: "05:10" });
  }

  /** Holds the table's request until `release`. */
  async function holdTable(page: Page): Promise<{ release: () => void }> {
    const held = Promise.withResolvers<void>();
    await page.route(isAirportTable, async (route) => {
      await held.promise;
      await route.continue().catch(() => undefined);
    });
    return { release: () => held.resolve() };
  }

  /** What the page keeps of the open form: the drafts in this tab. */
  const kept = (page: Page) =>
    page.evaluate(() => JSON.parse(window.sessionStorage.getItem("whenture.drafts") ?? "{}").forms);

  /** The end of the one part a write sent. */
  const sentEnd = (write: Parameters<typeof changeIn>[0], side: "start" | "end") =>
    (changeIn(write).parts as Record<string, Record<string, unknown>>[])[0]?.[side];

  test("an airport is found by name and by city, and picking it fills code, zone and name", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await newFlight(page, id);

    // By name, with a tap.
    await airportField(from(page)).fill("ninoy");
    const naia = from(page).getByRole("option", { name: `MNL ${NAIA}, Manila`, exact: true });
    await naia.tap();
    await expect(airportField(from(page))).toHaveValue("MNL");
    await expect(from(page).getByRole("option")).toHaveCount(0);
    await expect(from(page).getByText("Manila time", { exact: true })).toBeVisible();
    await expect(named(from(page), `${NAIA}, Manila`)).toBeVisible();

    // By city: Tokyo has more than one.
    await airportField(to(page)).fill("tokyo");
    await expect(to(page).getByRole("option", { name: /^NRT / })).toBeVisible();
    await to(page)
      .getByRole("option", { name: `HND ${HANEDA}, Tokyo`, exact: true })
      .click();
    await expect(airportField(to(page))).toHaveValue("HND");
    await expect(to(page).getByText("Tokyo time", { exact: true })).toBeVisible();
    await expect(named(to(page), `${HANEDA}, Tokyo`)).toBeVisible();

    for (const [end, name] of [
      [from(page), NAIA],
      [to(page), HANEDA],
    ] as const) {
      await addPlace(end).click();
      await expect(end.getByLabel("Airport name")).toHaveValue(name);
    }
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    expect(sentEnd(writes[0], "start")).toMatchObject({ airport: "MNL", tz: MANILA, name: NAIA });
    expect(sentEnd(writes[0], "end")).toMatchObject({ airport: "HND", tz: TOKYO, name: HANEDA });
  });

  test("a known airport shows its zone as text, and Save sends code, zone and name", async ({
    page,
    device,
  }) => {
    for (const how of ["Enter", "tap"] as const) {
      const id = await device.create(exampleTrip());
      const writes = trackWrites(page);
      await newFlight(page, id);
      await fillEnd(page, "Departure", { airport: "MNL" });
      await airportField(to(page)).fill(" hnd ");

      await expect(from(page).getByText("Manila time", { exact: true })).toBeVisible();
      await expect(to(page).getByText("Tokyo time", { exact: true })).toBeVisible();
      await expect(zoneField(page, "Departure")).toHaveCount(0);
      await expect(zoneField(page, "Arrival")).toHaveCount(0);
      await expect(named(to(page), `${HANEDA}, Tokyo`)).toBeVisible();

      await expect(airportField(to(page))).toBeFocused();
      if (how === "Enter") {
        // The list is open, and no row was chosen with the arrow keys.
        await expect(to(page).getByRole("option").first()).toBeVisible();
        await page.keyboard.press("Enter");
      } else {
        // On an iPhone a tap doesn't take focus away from the field.
        await page.evaluate(() => {
          document.addEventListener("mousedown", (event) => event.preventDefault(), true);
        });
        await airportField(to(page)).press("Escape");
        await save(page).tap();
      }
      await expect(title(page), how).toHaveText("Manila to Tokyo");
      expect(writes, how).toHaveLength(1);
      expect(sentEnd(writes[0], "start"), how).toMatchObject({
        airport: "MNL",
        tz: MANILA,
        name: NAIA,
      });
      expect(sentEnd(writes[0], "end"), how).toMatchObject({
        airport: "HND",
        tz: TOKYO,
        name: HANEDA,
      });
      await page.reload();
    }
  });

  test("Change brings the zone search back, a different zone is kept and sent, and another airport resets it", async ({
    page,
    device,
  }) => {
    for (const next of ["MNL", "BKK"]) {
      const id = await device.create(exampleTrip());
      const writes = trackWrites(page);
      await newFlight(page, id);
      await fillEnd(page, "Arrival", { airport: "ICN" });
      await fillEnd(page, "Departure", { airport: "HND" });
      await expect(from(page).getByText("Tokyo time", { exact: true })).toBeVisible();
      await from(page).getByRole("button", { name: "Change", exact: true }).click();
      await expect(zoneField(page, "Departure")).toBeFocused();
      await expect(zoneField(page, "Departure")).toHaveValue(TOKYO);
      await chooseZone(page, "Departure time zone", MANILA);

      await fillEnd(page, "Departure", { airport: next });
      if (next === "MNL") {
        await expect(from(page).getByText("Manila time", { exact: true })).toBeVisible();
        await expect(zoneField(page, "Departure")).toHaveCount(0);
      } else {
        await expect(zoneField(page, "Departure")).toHaveValue(MANILA);
        await expect(from(page).getByText("Bangkok time", { exact: true })).toHaveCount(0);
      }
      await save(page).click();
      await expect(title(page), next).toHaveText("Manila to Tokyo");
      expect(sentEnd(writes[0], "start"), next).toMatchObject({ airport: next, tz: MANILA });
      await page.reload();
    }
  });

  test("an unknown code empties the zone and name the airport set, and saves by hand", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await newFlight(page, id);
    await fillEnd(page, "Departure", { airport: "MNL" });
    await expect(named(from(page), `${NAIA}, Manila`)).toBeVisible();
    await fillEnd(page, "Departure", { airport: UNKNOWN });
    await expect(zoneField(page, "Departure")).toHaveValue("");
    await expect(named(from(page), `${NAIA}, Manila`)).toHaveCount(0);
    await addPlace(from(page)).click();
    await expect(from(page).getByLabel("Airport name")).toHaveValue("");

    await chooseZone(page, "Departure time zone", MANILA);
    await fillEnd(page, "Arrival", { airport: "HND" });
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    expect(sentEnd(writes[0], "start")).toMatchObject({ airport: UNKNOWN, tz: MANILA, name: null });
  });

  test("text that is not a code stays in the field, shows the message at Save, and nothing is sent", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await newFlight(page, id);

    // One letter added to a chosen airport's code, with the field still in focus.
    await airportField(to(page)).fill("HND");
    await expect(to(page).getByText("Tokyo time", { exact: true })).toBeVisible();
    await airportField(to(page)).press("End");
    await airportField(to(page)).press("X");
    await expect(airportField(to(page))).toBeFocused();
    await expect(airportField(to(page))).toHaveValue("HNDX");
    await expect(zoneField(page, "Arrival")).toHaveValue("");
    await expect(named(to(page), `${HANEDA}, Tokyo`)).toHaveCount(0);

    // Typed over a chosen airport, then left.
    await fillEnd(page, "Departure", { airport: "MNL" });
    await expect(named(from(page), `${NAIA}, Manila`)).toBeVisible();
    await airportField(from(page)).fill("Manila");
    await page.getByLabel("Title").focus();
    await expect(airportField(from(page))).toHaveValue("Manila");
    await expect(zoneField(page, "Departure")).toHaveValue("");
    await expect(named(from(page), `${NAIA}, Manila`)).toHaveCount(0);

    await save(page).click();
    for (const end of [from(page), to(page)]) {
      await expect(airportField(end)).toHaveAccessibleDescription(/3-letter code/);
      await addPlace(end).click();
      await expect(end.getByLabel("Airport name")).toHaveValue("");
    }
    await expect(airportField(from(page))).toHaveValue("Manila");
    expect(writes).toEqual([]);
  });

  test("with the table held back, then refused, the form works by hand", async ({
    page,
    device,
  }) => {
    /** A whole end of the request, as `newFlight` and the steps below typed it. */
    const typedEnd = (side: "start" | "end", airport: string, tz: string) => ({
      ...(side === "start"
        ? { date: "2027-10-04", time: "23:50" }
        : { date: "2027-10-05", time: "05:10" }),
      tz,
      airport,
      name: null,
      terminal: null,
      address: null,
    });
    // Held: filled by hand and saved as typed.
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    const first = await holdTable(page);
    await newFlight(page, id, false);
    await expect(page.locator("[data-airports]")).toHaveAttribute("data-airports", "loading");
    await chooseZone(page, "Departure time zone", MANILA);
    await chooseZone(page, "Arrival time zone", TOKYO);
    await fillEnd(page, "Departure", { airport: "MNL" });
    await fillEnd(page, "Arrival", { airport: "HND" });
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    expect(sentEnd(writes[0], "start")).toEqual(typedEnd("start", "MNL", MANILA));
    expect(sentEnd(writes[0], "end")).toEqual(typedEnd("end", "HND", TOKYO));
    first.release();
    await page.unrouteAll({ behavior: "wait" });

    // Released after typing: nothing on the form changes.
    const second = await holdTable(page);
    await newFlight(page, id, false);
    await chooseZone(page, "Departure time zone", MANILA);
    await chooseZone(page, "Arrival time zone", BANGKOK);
    await fillEnd(page, "Departure", { airport: "MNL" });
    await fillEnd(page, "Arrival", { airport: "HND" });
    // The arrival's list is open, with no rows until the table comes.
    await airportField(to(page)).press("Backspace");
    await airportField(to(page)).press("D");
    await expect(page.locator("[data-airports]")).toHaveAttribute("data-airports", "loading");
    const before = await kept(page);
    const released = trackWrites(page);
    second.release();
    await airportsArrived(page);
    await expect(from(page).getByText("Manila time", { exact: true })).toBeVisible();
    expect(await kept(page)).toEqual(before);
    // Picking the airport the field already names changes nothing either.
    await to(page)
      .getByRole("option", { name: `HND ${HANEDA}, Tokyo`, exact: true })
      .click();
    await expect(to(page).getByRole("option")).toHaveCount(0);
    expect(await kept(page)).toEqual(before);
    await expect(zoneField(page, "Arrival")).toHaveValue(BANGKOK);
    for (const end of [from(page), to(page)]) await expect(addPlace(end)).toBeVisible();
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    expect(sentEnd(released[0], "start")).toEqual(typedEnd("start", "MNL", MANILA));
    expect(sentEnd(released[0], "end")).toEqual(typedEnd("end", "HND", BANGKOK));
    await page.unrouteAll({ behavior: "wait" });

    // Refused: no error, and a flight filled by hand saves.
    await page.route(isAirportTable, (route) => route.abort());
    const third = await device.create(exampleTrip());
    const later = trackWrites(page);
    await newFlight(page, third, false);
    await expect(page.locator("[data-airports]")).toHaveAttribute("data-airports", "failed");
    await expect(page.locator("form [role=alert]:not(:empty)")).toHaveCount(0);
    await chooseZone(page, "Departure time zone", MANILA);
    await chooseZone(page, "Arrival time zone", TOKYO);
    await fillEnd(page, "Departure", { airport: "MNL" });
    await fillEnd(page, "Arrival", { airport: "HND" });
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    expect(sentEnd(later[0], "start")).toEqual(typedEnd("start", "MNL", MANILA));
    expect(sentEnd(later[0], "end")).toEqual(typedEnd("end", "HND", TOKYO));
  });

  test("the arrival date follows, then stays once it differs", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}/bookings/new?type=flight`);
    const [departure, arrival] = [from(page).getByLabel("Date"), to(page).getByLabel("Date")];
    await departure.fill("2027-10-04");
    await expect(arrival).toHaveValue("2027-10-04");
    await departure.fill("2027-10-06");
    await expect(arrival).toHaveValue("2027-10-06");
    await arrival.fill("2027-10-07");
    await departure.fill("2027-10-05");
    await expect(arrival).toHaveValue("2027-10-07");
    await departure.fill("");
    await expect(departure).toHaveValue("");
    await expect(arrival).toHaveValue("2027-10-07");
  });

  test("More details is closed at first, opens on a tap and stays open when emptied", async ({
    page,
    device,
  }) => {
    test.setTimeout(120_000);
    const id = await device.create(exampleTrip());
    const labels = ["Terminal (optional)", "Airport name (optional)", "Address (optional)"];
    const shown = async (end: Locator, count: number) => {
      for (const label of labels) {
        await expect(end.getByLabel(label, { exact: true }), label).toHaveCount(count);
      }
    };

    // Closed at first, opened by a tap, and open when emptied.
    await newFlight(page, id);
    await shown(from(page), 0);
    await shown(to(page), 0);
    await addPlace(from(page)).tap();
    await shown(from(page), 1);
    await expect(from(page).getByLabel("Airport name")).toBeFocused();
    await from(page).getByLabel("Terminal").fill("3");
    await from(page).getByLabel("Terminal").fill("");
    await shown(from(page), 1);
    await expect(addPlace(from(page))).toHaveCount(0);

    // A stored address alone, or a name that is not the airport's alone, opens it.
    const lone = (start: Record<string, string>) =>
      newBooking("Manila to Tokyo", {
        parts: [
          {
            start: { date: "2027-10-04", time: "23:50", tz: MANILA, airport: "MNL", ...start },
            end: { date: "2027-10-05", time: "05:10", tz: TOKYO, airport: "HND" },
          },
        ],
      });
    const addressed = lone({ address: "1 Example Road" });
    const renamed = lone({ name: "Example Manila Airport" });
    await device.change(id, addressed, renamed);
    for (const booking of [addressed, renamed]) {
      await page.goto(`/trips/${id}/bookings/${booking.id}/edit`);
      await airportsArrived(page);
      await shown(from(page), 1);
      await shown(to(page), 0);
    }

    // The rows, Change and More details are big enough and work from the keyboard.
    await newFlight(page, await device.create(exampleTrip()));
    await fillEnd(page, "Departure", { airport: "MNL" });
    await airportField(to(page)).focus();
    await page.keyboard.type("tok");
    const rows = to(page).getByRole("option");
    await expect(rows.first()).toBeVisible();
    await expect(from(page).getByRole("button", { name: "Change", exact: true })).toBeVisible();
    await expectTouchable(page, "airport search", page.locator("form"));
    // With the field at the foot of the screen, the rows start below it.
    await airportField(to(page)).evaluate((field) => field.scrollIntoView({ block: "end" }));
    const count = await rows.count();
    expect(count).toBeGreaterThan(4);
    await page.keyboard.press("ArrowDown");
    await expect(rows.first()).toHaveAttribute("aria-selected", "true");
    await expect(rows.first()).toBeInViewport();
    for (let row = 1; row < count; row += 1) await page.keyboard.press("ArrowDown");
    const last = rows.nth(count - 1);
    await expect(last).toHaveAttribute("aria-selected", "true");
    await expect(last).toBeInViewport();
    const code = (await last.getAttribute("aria-label"))?.split(" ")[0];
    await page.keyboard.press("Enter");
    await expect(airportField(to(page))).toHaveValue(code ?? "");
    await expect(rows).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add flight");

    await airportField(from(page)).focus();
    await page.keyboard.press("Shift+Tab");
    await expect(from(page).getByRole("button", { name: "Change", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(zoneField(page, "Departure")).toBeFocused();
    await expect(zoneField(page, "Departure")).toHaveValue(MANILA);
    await tabTo(page, addPlace(to(page)));
    await page.keyboard.press("Enter");
    await expect(to(page).getByLabel("Airport name")).toBeFocused();

    // The part's live region: the side, the airport, then one of three zone sentences.
    const odd = "ZZX|Example Field|Example City|ZZ|Mars/Olympus";
    await page.route(isAirportTable, (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: `export const NOTICE = "Example notice";
export const ROWS = ${JSON.stringify(
          [`HND|${HANEDA}|Tokyo|JP|${TOKYO}`, `MNL|${NAIA}|Manila|PH|${MANILA}`, odd].join("\n"),
        )};`,
      }),
    );
    await newFlight(page, await device.create(exampleTrip()));
    await fillEnd(page, "Departure", { airport: "MNL" });
    await expect(said(page)).toHaveAttribute("aria-live", "polite");
    await expect(said(page)).toHaveText(`Departure airport: ${NAIA}, Manila. Manila time.`);
    // Lost, then chosen again: read again.
    await airportField(from(page)).press("Backspace");
    await expect(said(page)).toHaveText("");
    await airportField(from(page)).press("L");
    await expect(said(page)).toHaveText(`Departure airport: ${NAIA}, Manila. Manila time.`);
    await chooseZone(page, "Arrival time zone", BANGKOK);
    await fillEnd(page, "Arrival", { airport: "HND" });
    await expect(said(page)).toHaveText(
      `Arrival airport: ${HANEDA}, Tokyo. Time zone kept as Bangkok time.`,
    );
    await fillEnd(page, "Departure", { airport: "ZZX" });
    await expect(said(page)).toHaveText(
      "Departure airport: Example Field, Example City. Choose a time zone.",
    );
    await page.unrouteAll({ behavior: "wait" });

    // With the table held back, a name too long to save opens it at Save, with the message.
    await newFlight(page, await device.create(exampleTrip()));
    await addPlace(from(page)).click();
    await from(page).getByLabel("Airport name").fill("n".repeat(201));
    const held = await holdTable(page);
    await page.reload();
    await expect(page.getByText("Restored what you typed")).toBeVisible();
    await shown(from(page), 0);
    await save(page).click();
    await expect(from(page).getByLabel("Airport name")).toHaveAccessibleDescription(
      "Keep this to 200 characters",
    );
    await expect(page.locator("[data-airports]")).toHaveAttribute("data-airports", "loading");
    held.release();
  });

  test("an older flight opens with its own values, and an unchanged Save sends nothing", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const older = newBooking("Manila to Tokyo", {
      parts: [
        {
          start: { date: "2027-10-04", time: "23:50", tz: TOKYO, airport: "MNL" },
          end: { date: "2027-10-05", time: "05:10", tz: TOKYO, airport: "HND" },
        },
      ],
    });
    await device.change(id, older);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}/bookings/${older.id}/edit`);
    await airportsArrived(page);
    await expect(zoneField(page, "Departure")).toHaveValue(TOKYO);
    await expect(to(page).getByText("Tokyo time", { exact: true })).toBeVisible();
    await expect(airportField(from(page))).toHaveValue("MNL");
    await addPlace(from(page)).click();
    await expect(from(page).getByLabel("Airport name")).toHaveValue("");
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    expect(writes).toEqual([]);
  });

  test("the table is requested once, and only when a flight form opens", async ({
    page,
    device,
  }) => {
    const asked: string[] = [];
    page.on("request", (request) => {
      if (isAirportTable(new URL(request.url()))) asked.push(request.url());
    });
    const id = await device.create(exampleTrip());
    await page.goto("/");
    await expect(page.getByText("Autumn test trip").first()).toBeVisible();
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(page.getByRole("link", { name: "Add booking" })).toBeVisible();
    await page.goto(`/trips/${id}/bookings/new?type=hotel&day=2027-10-05`);
    await expect(save(page)).toBeVisible();
    expect(asked).toEqual([]);

    await page.goto(`/trips/${id}/bookings/new?type=flight`);
    await airportsArrived(page);
    expect(asked).toHaveLength(1);
    await page.getByRole("button", { name: "Add connection" }).click();
    await expect(page.locator("[data-airports]")).toHaveCount(2);
    await airportsArrived(page);
    expect(asked).toHaveLength(1);
  });
});

test.describe("flight lookup", () => {
  const NAIA = "Ninoy Aquino International Airport";
  const HANEDA = "Tokyo International Airport";
  const CHEK_LAP_KOK = "Chek Lap Kok International Airport";
  const NARITA = "Narita International Airport";
  const MANILA = "Asia/Manila";
  const HONG_KONG = "Asia/Hong_Kong";
  /** The departure date every lookup here is for. */
  const DAY = "2027-10-04";
  const NEXT_DAY = "2027-10-05";
  const FILLED = "Filled from flight data. Check the times.";
  const FILLED_SOME = "Filled what the flight data has. Fill in the rest.";
  const NOT_FOUND = "No flight found for that number and date. Fill in the details by hand.";
  const UNAVAILABLE = "Flight data is not available right now. Fill in the details by hand.";
  const PAUSED = "Flight lookups are paused for now. Fill in the details by hand.";
  const ASK = "Enter the flight number and the departure date first.";
  const BUSY = "Many lookups today. They pause once the week's allowance is used.";
  /** A made-up line and address, in place of the source's. */
  const LINE = "Example flight data line";
  const LINK = "https://flight-data.example/about";

  const part = (page: Page, nth = 0) => page.locator("[data-part]").nth(nth);
  const numberField = (page: Page, nth = 0) => page.getByLabel("Flight number (optional)").nth(nth);
  const message = (page: Page, nth = 0) => part(page, nth).locator("[data-lookup-message]");
  /** What the lookup shows under its button; the live region reads the same words apart. */
  const panel = (page: Page, nth = 0) => part(page, nth).locator("[data-lookup]");
  const rows = (page: Page, nth = 0) => part(page, nth).locator("[data-leg]");
  const none = (page: Page, nth = 0) =>
    part(page, nth).getByRole("button", { name: "None of these", exact: true });

  /** A new flight form with its title, and the airport table here. */
  async function openFlight(page: Page, tripId: string): Promise<void> {
    await page.goto(`/trips/${tripId}/bookings/new?type=flight`);
    await page.getByLabel("Title").fill("Manila to Tokyo");
    await airportsArrived(page);
  }

  /** Types the nth part's number and departure date, then taps Look up flight. */
  async function lookUp(page: Page, number: string, date = DAY, nth = 0): Promise<void> {
    await numberField(page, nth).fill(number);
    await endFields(page, "Departure", nth).getByLabel("Date").fill(date);
    await lookupButton(page, nth).click();
  }

  /** Every field of the nth part, in order, as it reads now. */
  const partValues = (page: Page, nth = 0) =>
    part(page, nth)
      .locator("input")
      .evaluateAll((fields) => fields.map((field) => (field as HTMLInputElement).value));

  /**
   * Every value of `scope` (a part or one end), the ones behind More details and the zones shown as
   * text included: it opens each More details first.
   */
  async function allValues(scope: Locator): Promise<string[]> {
    const more = scope.getByRole("button", { name: "More details", exact: true });
    while ((await more.count()) > 0) await more.first().click();
    return scope
      .locator("input, p[id$='-zone']")
      .evaluateAll((fields) =>
        fields.map((field) =>
          field instanceof HTMLInputElement ? field.value : `zone ${field.textContent}`,
        ),
      );
  }

  interface Filled {
    airport: string;
    date: string;
    time: string;
    terminal: string;
    /** The zone shown as text. */
    zone: string;
    name: string;
  }

  async function expectEnd(end: Locator, filled: Filled): Promise<void> {
    await expect(airportField(end)).toHaveValue(filled.airport);
    await expect(end.getByLabel("Date")).toHaveValue(filled.date);
    await expect(end.getByLabel("Time", { exact: true })).toHaveValue(filled.time);
    await expect(end.getByLabel("Terminal")).toHaveValue(filled.terminal);
    await expect(end.getByText(filled.zone, { exact: true })).toBeVisible();
    await expect(end.getByLabel("Airport name")).toHaveValue(filled.name);
  }

  const side = (over: Record<string, string | null>) => ({
    airport: null,
    airportName: null,
    date: null,
    time: null,
    tz: null,
    terminal: null,
    ...over,
  });
  /** Written legs: Manila to Hong Kong, then Hong Kong to Narita, on DAY. */
  const FIRST_LEG = {
    departure: side({ airport: "MNL", date: DAY, time: "09:40", tz: MANILA, terminal: "3" }),
    arrival: side({ airport: "HKG", date: DAY, time: "11:55", tz: HONG_KONG, terminal: "1" }),
  };
  const SECOND_LEG = {
    departure: side({ airport: "HKG", date: DAY, time: "14:10", tz: HONG_KONG, terminal: "1" }),
    arrival: side({ airport: "NRT", date: DAY, time: "19:30", tz: TOKYO, terminal: "2" }),
  };
  const done = (legs: unknown[], over: Record<string, unknown> = {}) => ({
    status: "done",
    legs,
    attribution: LINE,
    attributionUrl: LINK,
    busyToday: false,
    ...over,
  });
  const failed = (reason: string, busyToday = false) => ({ status: "failed", reason, busyToday });

  /** Lets the page's work after an answer run before the page's clock is moved on. */
  const settle = (page: Page) => page.waitForTimeout(200);

  test("a lookup fills the part, and Save sends what typing it would", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await openFlight(page, id);
    const [from, to] = [endFields(page, "Departure"), endFields(page, "Arrival")];
    await expect(addPlace(from)).toHaveCount(1);
    await expect(addPlace(to)).toHaveCount(1);
    await lookUp(page, "ZZ428");
    await expect(panel(page).getByText(FILLED, { exact: true })).toBeVisible();
    // The terminals are on screen without a tap, and the zones show as text.
    await expect(addPlace(from)).toHaveCount(0);
    await expect(addPlace(to)).toHaveCount(0);
    await expectEnd(from, {
      airport: "MNL",
      date: DAY,
      time: "23:50",
      terminal: "3",
      zone: "Manila time",
      name: NAIA,
    });
    await expectEnd(to, {
      airport: "HND",
      date: NEXT_DAY,
      time: "05:10",
      terminal: "2",
      zone: "Tokyo time",
      name: HANEDA,
    });
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    expect(writes).toHaveLength(1);
    expect(changeIn(writes[0])).toEqual({
      type: "booking.add",
      id: expect.any(String),
      bookingType: "flight",
      title: "Manila to Tokyo",
      provider: null,
      confirmationCode: null,
      parts: [
        {
          number: "ZZ428",
          start: {
            date: DAY,
            time: "23:50",
            tz: MANILA,
            name: NAIA,
            airport: "MNL",
            terminal: "3",
            address: null,
          },
          end: {
            date: NEXT_DAY,
            time: "05:10",
            tz: TOKYO,
            name: HANEDA,
            airport: "HND",
            terminal: "2",
            address: null,
          },
        },
      ],
      price: null,
      paid: false,
      note: null,
      stopIds: [],
      status: "pending_confirm",
    });
  });

  test("a lookup on a connection fills only that part, and keeps what was typed meanwhile", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await openFlight(page, id);
    await fillEnd(page, "Departure", { date: DAY, time: "23:50", airport: "MNL" });
    await fillEnd(page, "Arrival", { date: NEXT_DAY, time: "05:10", airport: "HND" });
    await page.getByRole("button", { name: "Add connection" }).click();
    await fillEnd(page, "Departure", { time: "08:00" }, 1);
    await page.getByRole("button", { name: "Add return" }).click();
    await fillEnd(page, "Departure", { date: "2027-10-12", time: "15:00" }, 2);
    const returned = await allValues(part(page, 2));

    const held = await holdLookupGets(page);
    await lookUp(page, "ZZ900", NEXT_DAY, 1);
    await held.reached;
    await expect(panel(page, 1).getByText("Looking up ZZ900", { exact: true })).toBeVisible();
    // Meanwhile: the first flight's time, and the connection's own arrival address.
    await endFields(page, "Departure").getByLabel("Time", { exact: true }).fill("23:55");
    await fillEnd(page, "Arrival", { address: "9 Example Road" }, 1);
    const first = await allValues(part(page));
    const connectionFrom = await allValues(endFields(page, "Departure", 1));
    held.release();

    await expect(panel(page, 1).getByText(FILLED_SOME, { exact: true })).toBeVisible();
    const connection = endFields(page, "Arrival", 1);
    await expectEnd(connection, {
      airport: "HKG",
      date: NEXT_DAY,
      time: "13:15",
      terminal: "1",
      zone: "Hong Kong time",
      name: CHEK_LAP_KOK,
    });
    await expect(connection.getByLabel("Address")).toHaveValue("9 Example Road");
    await expect(airportField(endFields(page, "Departure", 1))).toHaveValue("HND");
    await expect(endFields(page, "Departure", 1).getByLabel("Time", { exact: true })).toHaveValue(
      "08:00",
    );
    expect(await allValues(endFields(page, "Departure", 1))).toEqual(connectionFrom);
    await expect(endFields(page, "Departure").getByLabel("Time", { exact: true })).toHaveValue(
      "23:55",
    );
    await expect(airportField(endFields(page, "Departure"))).toHaveValue("MNL");
    await expect(airportField(endFields(page, "Arrival"))).toHaveValue("HND");
    expect(await allValues(part(page))).toEqual(first);
    await expect(panel(page).getByText(FILLED_SOME)).toHaveCount(0);
    expect(await allValues(part(page, 2))).toEqual(returned);
  });

  test("an answer with one side fills that side, says so, and keeps what was typed on the other", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await openFlight(page, id);
    await fillEnd(page, "Departure", {
      time: "09:00",
      airport: "BKK",
      terminal: "T9",
      name: "Typed airport name",
      address: "1 Example Road",
    });
    await lookUp(page, "ZZ900");
    await expect(panel(page).getByText(FILLED_SOME, { exact: true })).toBeVisible();
    const from = endFields(page, "Departure");
    await expect(from.getByLabel("Date")).toHaveValue(DAY);
    await expect(from.getByLabel("Time", { exact: true })).toHaveValue("09:00");
    await expect(airportField(from)).toHaveValue("BKK");
    await expect(from.getByText("Bangkok time", { exact: true })).toBeVisible();
    await expect(from.getByLabel("Terminal")).toHaveValue("T9");
    await expect(from.getByLabel("Airport name")).toHaveValue("Typed airport name");
    await expect(from.getByLabel("Address")).toHaveValue("1 Example Road");
    await expectEnd(endFields(page, "Arrival"), {
      airport: "HKG",
      date: DAY,
      time: "13:15",
      terminal: "1",
      zone: "Hong Kong time",
      name: CHEK_LAP_KOK,
    });
  });

  test("two legs ask which flight, the chosen one fills, and None of these fills nothing", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await openFlight(page, id);
    await lookUp(page, "ZZ500");
    await expect(panel(page).getByText("Which flight?", { exact: true })).toBeVisible();
    await expect(rows(page)).toHaveText(["MNL 09:40 to HKG 11:55", "HKG 14:10 to NRT 19:30"]);
    // The rows, then None of these last.
    await expect(
      part(page).getByRole("group", { name: "Which flight?" }).getByRole("button"),
    ).toHaveText(["MNL 09:40 to HKG 11:55", "HKG 14:10 to NRT 19:30", "None of these"]);
    await rows(page).nth(1).click();
    await expect(rows(page)).toHaveCount(0);
    await expect(panel(page).getByText(FILLED, { exact: true })).toBeVisible();
    await expectEnd(endFields(page, "Departure"), {
      airport: "HKG",
      date: DAY,
      time: "14:10",
      terminal: "1",
      zone: "Hong Kong time",
      name: CHEK_LAP_KOK,
    });
    await expectEnd(endFields(page, "Arrival"), {
      airport: "NRT",
      date: DAY,
      time: "19:30",
      terminal: "2",
      zone: "Tokyo time",
      name: NARITA,
    });

    // None of these: every value stays as typed.
    await openFlight(page, await device.create(exampleTrip()));
    await fillEnd(page, "Departure", { time: "07:00", airport: "BKK" });
    await fillEnd(page, "Arrival", { date: DAY, time: "09:00", airport: "MNL" });
    await numberField(page).fill("ZZ500");
    await endFields(page, "Departure").getByLabel("Date").fill(DAY);
    const typed = await allValues(part(page));
    await lookupButton(page).click();
    await expect(rows(page)).toHaveCount(2);
    await none(page).click();
    await expect(rows(page)).toHaveCount(0);
    await expect(panel(page).getByText("Which flight?")).toHaveCount(0);
    expect(await allValues(part(page))).toEqual(typed);
    await expect(panel(page).getByText(/^Filled/)).toHaveCount(0);

    // A leg with no departure code or time reads "not given" in their places.
    await openFlight(page, await device.create(exampleTrip()));
    const gap = { ...FIRST_LEG, departure: side({ date: DAY, tz: MANILA, terminal: "3" }) };
    await answerLookups(page, { body: done([gap, SECOND_LEG]) });
    await lookUp(page, "ZZ500");
    await expect(rows(page)).toHaveText([
      "not given not given to HKG 11:55",
      "HKG 14:10 to NRT 19:30",
    ]);
  });

  test("not found, unavailable and paused each say so at the flight number field, keep what was typed and save by hand", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await openFlight(page, id);
    await fillEnd(page, "Departure", { time: "23:50", airport: "MNL" });
    await fillEnd(page, "Arrival", { date: NEXT_DAY, airport: "HND" });
    await numberField(page).fill("ZZ404");
    await endFields(page, "Departure").getByLabel("Date").fill(DAY);
    // Every value, hidden ones and zones shown as text included, before the first tap.
    const typed = await allValues(part(page));
    await lookupButton(page).click();
    const says = async (text: string) => {
      await expect(message(page)).toHaveText(text);
      await expect(numberField(page)).toHaveAccessibleDescription(text);
      await expect(numberField(page)).not.toHaveAttribute("aria-invalid", "true");
      expect(await allValues(part(page))).toEqual(typed);
    };
    await says(NOT_FOUND);

    // A new lookup removes the old message.
    const held = await holdLookupGets(page);
    await lookupButton(page).click();
    await held.reached;
    await expect(message(page)).toHaveCount(0);
    await expect(numberField(page)).toHaveAccessibleDescription("");
    held.release();
    await says(NOT_FOUND);
    await page.unrouteAll({ behavior: "ignoreErrors" });

    for (const [reason, text] of [
      ["unavailable", UNAVAILABLE],
      ["limit_reached", PAUSED],
      ["bad_request", ASK],
    ] as const) {
      await answerLookups(page, { body: failed(reason) });
      await lookupButton(page).click();
      await says(text);
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }
    // A refused POST.
    await page.route(isLookupPost, (route) =>
      route.fulfill({ status: 503, json: { code: "unavailable" } }),
    );
    await lookupButton(page).click();
    await says(UNAVAILABLE);
    await page.unrouteAll({ behavior: "ignoreErrors" });
    expect(writes).toEqual([]);

    // Save goes to the empty arrival time, not to the flight number, and then saves.
    await save(page).click();
    const arrivalTime = endFields(page, "Arrival").getByLabel("Time", { exact: true });
    await expect(arrivalTime).toBeFocused();
    await expect(message(page)).toHaveText(UNAVAILABLE);
    expect(writes).toEqual([]);
    await arrivalTime.fill("05:10");
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    const [stored] = await device.bookings(id);
    expect(stored?.parts).toEqual([
      {
        number: "ZZ404",
        start: {
          date: DAY,
          time: "23:50",
          tz: MANILA,
          name: NAIA,
          airport: "MNL",
          terminal: null,
          address: null,
        },
        end: {
          date: NEXT_DAY,
          time: "05:10",
          tz: TOKYO,
          name: HANEDA,
          airport: "HND",
          terminal: null,
          address: null,
        },
      },
    ]);
  });

  test("a tap with no number or no date asks for them and sends nothing", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const sent = trackLookups(page);
    await openFlight(page, id);
    const date = endFields(page, "Departure").getByLabel("Date");
    for (const [number, day] of [
      ["", ""],
      ["ZZ428", ""],
      ["", DAY],
      ["not a flight", DAY],
      ["ZZ12345", DAY],
    ] as const) {
      await numberField(page).fill(number);
      await date.fill(day);
      await expect(message(page)).toHaveCount(0);
      await lookupButton(page).click();
      await expect(message(page), `${number} ${day}`).toHaveText(ASK);
      await expect(numberField(page)).toHaveAccessibleDescription(ASK);
    }
    await page.waitForTimeout(500);
    expect(sent).toEqual([]);
  });

  test("a lookup stops 30 seconds after the tap", async ({ page, device }) => {
    test.setTimeout(120_000);
    const sent = trackLookups(page);
    const finished: string[] = [];
    page.on("requestfinished", (request) => {
      if (isLookupGet(new URL(request.url()))) finished.push(request.url());
    });
    await page.clock.install();
    const tripId = await device.create(exampleTrip());
    /** Where the page's clock stops next: each run's stop is later than where the last one ended. */
    let stopAt = Date.now();
    /** Opens a new form, stops the page's clock, and looks up ZZ428. */
    const start = async () => {
      sent.length = 0;
      finished.length = 0;
      await page.clock.resume();
      await openFlight(page, tripId);
      stopAt += 120_000;
      await page.clock.pauseAt(stopAt);
      await lookUp(page, "ZZ428");
    };
    const gets = () => sent.filter((one) => one.method === "GET").length;
    const timesOut = async (requests: number) => {
      await settle(page);
      await page.clock.runFor(29_999);
      await settle(page);
      await expect(panel(page).getByText("Looking up ZZ428", { exact: true })).toBeVisible();
      await expect(message(page)).toHaveCount(0);
      expect(sent).toHaveLength(requests);
      await page.clock.runFor(1);
      await expect(message(page)).toHaveText(UNAVAILABLE);
      await expect(panel(page).getByText("Looking up ZZ428")).toHaveCount(0);
      await page.clock.runFor(10_000);
      await settle(page);
      expect(sent).toHaveLength(requests);
    };
    /** After the held request is let go: nothing more is sent, and no value of either side moved. */
    const nothingFilled = async (requests: number, values: string[]) => {
      await page.waitForTimeout(1_000);
      await page.clock.runFor(10_000);
      await settle(page);
      expect(sent).toHaveLength(requests);
      await expect(message(page)).toHaveText(UNAVAILABLE);
      await expect(airportField(endFields(page, "Departure"))).toHaveValue("");
      await expect(airportField(endFields(page, "Arrival"))).toHaveValue("");
      expect(await allValues(part(page))).toEqual(values);
      await expect(panel(page).getByText(/^Filled/)).toHaveCount(0);
    };

    // The poll keeps answering running.
    await answerLookups(page, { body: { status: "running" }, retryAfter: "1" });
    await start();
    // Each poll starts on its second, never before it.
    for (let polls = 1; polls < 30; polls += 1) {
      await expect.poll(() => finished.length).toBe(polls);
      await settle(page);
      expect(gets()).toBe(polls);
      await page.clock.runFor(999);
      await settle(page);
      expect(gets()).toBe(polls);
      await page.clock.runFor(1);
    }
    await expect.poll(() => finished.length).toBe(30);
    await settle(page);
    expect(gets()).toBe(30);
    await expect(message(page)).toHaveCount(0);
    await page.clock.runFor(999);
    await settle(page);
    expect(gets()).toBe(30);
    await expect(message(page)).toHaveCount(0);
    await page.clock.runFor(1);
    await expect(message(page)).toHaveText(UNAVAILABLE);
    await page.clock.runFor(10_000);
    await settle(page);
    expect(gets()).toBe(30);
    expect(sent.filter((one) => one.method === "POST")).toHaveLength(1);
    await page.unrouteAll({ behavior: "ignoreErrors" });

    // The POST is held and never answers.
    const post = Promise.withResolvers<void>();
    const postReached = Promise.withResolvers<void>();
    await page.route(isLookupPost, async (route) => {
      postReached.resolve();
      await post.promise;
      const { id } = route.request().postDataJSON() as { id: string };
      await route.fulfill({ status: 202, json: { id, status: "queued" } }).catch(() => undefined);
    });
    await page.route(isLookupGet, (route) =>
      route.fulfill({ json: { id: "x", ...done([FIRST_LEG]) } }),
    );
    await start();
    await postReached.promise;
    await timesOut(1);
    let values = await allValues(part(page));
    post.resolve();
    await nothingFilled(1, values);
    await page.unrouteAll({ behavior: "ignoreErrors" });

    // One GET is held and never answers.
    const get = Promise.withResolvers<void>();
    const getReached = Promise.withResolvers<void>();
    await page.route(isLookupPost, (route) => {
      const { id } = route.request().postDataJSON() as { id: string };
      return route.fulfill({ status: 202, json: { id, status: "queued" } });
    });
    await page.route(isLookupGet, async (route) => {
      getReached.resolve();
      await get.promise;
      await route.fulfill({ json: { id: "x", ...done([FIRST_LEG]) } }).catch(() => undefined);
    });
    await start();
    await getReached.promise;
    await timesOut(2);
    values = await allValues(part(page));
    get.resolve();
    await nothingFilled(2, values);
  });

  test("the poll waits as long as Retry-After says", async ({ page, device }) => {
    const gets: string[] = [];
    page.on("requestfinished", (request) => {
      if (isLookupGet(new URL(request.url()))) gets.push(request.url());
    });
    const sent = trackLookups(page);
    /** Polls started, answered or not. */
    const started = () => sent.filter((one) => one.method === "GET").length;
    await page.clock.install();
    const id = await device.create(exampleTrip());
    await answerLookups(
      page,
      { body: { status: "running" }, retryAfter: "1" },
      { body: { status: "running" }, retryAfter: "3" },
      { body: failed("not_found") },
    );
    await openFlight(page, id);
    await page.clock.pauseAt(Date.now() + 60_000);
    await lookUp(page, "ZZ428");
    await expect.poll(() => gets.length).toBe(1);
    await settle(page);
    expect(started()).toBe(1);
    await page.clock.runFor(999);
    await settle(page);
    expect(started()).toBe(1);
    await page.clock.runFor(1);
    await expect.poll(() => gets.length).toBe(2);
    await settle(page);
    expect(started()).toBe(2);
    await page.clock.runFor(2_999);
    await settle(page);
    expect(started()).toBe(2);
    await page.clock.runFor(1);
    await expect.poll(() => gets.length).toBe(3);
    await expect(message(page)).toHaveText(NOT_FOUND);
    await page.clock.runFor(10_000);
    await settle(page);
    expect(started()).toBe(3);
  });

  test("a changed number or date drops the lookup and its message", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const sent = trackLookups(page);
    const date = () => endFields(page, "Departure").getByLabel("Date");
    const nothingFilled = async (what: string) => {
      await page.waitForTimeout(1_000);
      await expect(airportField(endFields(page, "Departure")), what).toHaveValue("");
      await expect(airportField(endFields(page, "Arrival")), what).toHaveValue("");
      await expect(panel(page).getByText(/^Filled|^Looking up/), what).toHaveCount(0);
    };
    for (const [what, change] of [
      ["number", () => numberField(page).fill("ZZ429")],
      [
        "number and back",
        async () => {
          await numberField(page).fill("ZZ429");
          await numberField(page).fill("ZZ428");
        },
      ],
      ["date", () => date().fill(NEXT_DAY)],
      [
        "date and back",
        async () => {
          await date().fill(NEXT_DAY);
          await date().fill(DAY);
        },
      ],
    ] as const) {
      await openFlight(page, id);
      // Were it not dropped, its written answer would fill Manila to Hong Kong.
      const held = await holdLookupGets(page, done([FIRST_LEG]));
      await lookUp(page, "ZZ428");
      await held.reached;
      const before = sent.length;
      await change();
      await expect.poll(held.cancelled, what).toBe(1);
      held.release();
      await nothingFilled(what);
      expect(sent, what).toHaveLength(before);
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }

    // A choice of legs goes, and so does a message.
    for (const [what, change] of [
      ["number", () => numberField(page).fill("ZZ5000")],
      ["date", () => date().fill(NEXT_DAY)],
    ] as const) {
      await openFlight(page, id);
      await lookUp(page, "ZZ500");
      await expect(rows(page)).toHaveCount(2);
      await change();
      await expect(rows(page), what).toHaveCount(0);
      await expect(panel(page).getByText("Which flight?"), what).toHaveCount(0);
      await expect(none(page), what).toHaveCount(0);

      await lookUp(page, "ZZ404");
      await expect(message(page), what).toHaveText(NOT_FOUND);
      await change();
      await expect(message(page), what).toHaveCount(0);
      await expect(numberField(page), what).toHaveAccessibleDescription("");
    }
  });

  test("while a lookup runs the part says so, a second tap sends nothing, and the form still saves", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const sent = trackLookups(page);
    await openFlight(page, id);
    const held = await holdLookupGets(page);
    await lookUp(page, "zz 428");
    await held.reached;
    await expect(panel(page).getByText("Looking up ZZ428", { exact: true })).toBeVisible();
    await lookupButton(page).click();
    await page.waitForTimeout(500);
    expect(sent.filter((one) => one.method === "POST")).toHaveLength(1);
    await fillEnd(page, "Departure", { time: "23:55", airport: "MNL" });
    await fillEnd(page, "Arrival", { date: NEXT_DAY, time: "05:15", airport: "HND" });
    await save(page).click();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    held.release();
    const [stored] = await device.bookings(id);
    expect(stored?.parts).toEqual([
      {
        number: "zz 428",
        start: {
          date: DAY,
          time: "23:55",
          tz: MANILA,
          name: NAIA,
          airport: "MNL",
          terminal: null,
          address: null,
        },
        end: {
          date: NEXT_DAY,
          time: "05:15",
          tz: TOKYO,
          name: HANEDA,
          airport: "HND",
          terminal: null,
          address: null,
        },
      },
    ]);
  });

  /** Lets the Save's write reach the API and holds its answer until `release`. */
  async function holdSaveAnswer(page: Page, tripId: string) {
    const held = Promise.withResolvers<void>();
    const applied = Promise.withResolvers<void>();
    await page.route(changesPath(tripId), async (route) => {
      const response = await route.fetch();
      applied.resolve();
      await held.promise;
      await route.fulfill({ response });
    });
    return { applied: applied.promise, release: () => held.resolve() };
  }

  test("Save drops a running lookup", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    const sent = trackLookups(page);
    await openFlight(page, id);
    await fillEnd(page, "Departure", { time: "23:55", airport: "MNL" });
    await fillEnd(page, "Arrival", { date: NEXT_DAY, time: "05:15", airport: "HND" });
    // Were it not dropped, its written answer would fill Manila to Hong Kong.
    const lookupHeld = await holdLookupGets(page, done([FIRST_LEG]));
    await lookUp(page, "ZZ428");
    await lookupHeld.reached;
    const typed = await allValues(part(page));
    const before = sent.length;
    const saveHeld = await holdSaveAnswer(page, id);
    await save(page).click();
    await saveHeld.applied;
    await expect.poll(lookupHeld.cancelled).toBe(1);
    lookupHeld.release();
    await page.waitForTimeout(1_000);
    // The Save's answer is still held: the form is as typed, and nothing more was sent.
    expect(await allValues(part(page))).toEqual(typed);
    await expect(panel(page).getByText(/^Filled|^Looking up/)).toHaveCount(0);
    expect(sent).toHaveLength(before);
    saveHeld.release();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    expect(writes).toHaveLength(1);
    const [stored] = await device.bookings(id);
    expect(stored?.parts).toEqual(changeIn(writes[0]).parts);
    expect(stored?.parts).toMatchObject([
      { start: { time: "23:55", terminal: null }, end: { time: "05:15", terminal: null } },
    ]);
  });

  test("Save drops an open choice of legs", async ({ page, device }) => {
    const other = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await openFlight(page, other);
    await fillEnd(page, "Departure", { time: "23:55", airport: "MNL" });
    await fillEnd(page, "Arrival", { date: NEXT_DAY, time: "05:15", airport: "HND" });
    await answerLookups(page, { body: done([FIRST_LEG, SECOND_LEG]) });
    await lookUp(page, "ZZ500");
    await expect(rows(page)).toHaveCount(2);
    const chosen = await allValues(part(page));
    const held = await holdSaveAnswer(page, other);
    await save(page).click();
    await held.applied;
    await expect(rows(page)).toHaveCount(0);
    await expect(none(page)).toHaveCount(0);
    await expect(panel(page).getByText("Which flight?")).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(await allValues(part(page))).toEqual(chosen);
    await expect(panel(page).getByText(/^Filled/)).toHaveCount(0);
    held.release();
    await expect(title(page)).toHaveText("Manila to Tokyo");
    expect(writes).toHaveLength(1);
    const [saved] = await device.bookings(other);
    expect(saved?.parts).toMatchObject([
      {
        number: "ZZ500",
        start: { airport: "MNL", time: "23:55", terminal: null },
        end: { airport: "HND", time: "05:15", terminal: null },
      },
    ]);
  });

  test("removing the part or closing the form drops the lookup", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const sent = trackLookups(page);
    await openFlight(page, id);
    await fillEnd(page, "Departure", { date: DAY, time: "23:50", airport: "MNL" });
    await page.getByRole("button", { name: "Add connection" }).click();
    const first = await partValues(page);
    // Were it not dropped, its written answer would fill Manila to Hong Kong.
    let held = await holdLookupGets(page, done([FIRST_LEG]));
    await lookUp(page, "ZZ428", DAY, 1);
    await held.reached;
    let before = sent.length;
    await page.getByRole("button", { name: "Remove flight 2" }).click();
    await expect(page.locator("[data-part]")).toHaveCount(1);
    await expect.poll(held.cancelled).toBe(1);
    held.release();
    await page.waitForTimeout(1_000);
    expect(sent).toHaveLength(before);
    expect(await partValues(page)).toEqual(first);
    await expect(page.locator("[data-lookup]").getByText(/^Filled|^Looking up/)).toHaveCount(0);
    await page.unrouteAll({ behavior: "ignoreErrors" });

    held = await holdLookupGets(page, done([FIRST_LEG]));
    await lookUp(page, "ZZ428");
    await held.reached;
    before = sent.length;
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.locator("[data-part]")).toHaveCount(0);
    await expect.poll(held.cancelled).toBe(1);
    held.release();
    await page.waitForTimeout(1_000);
    expect(sent).toHaveLength(before);
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.goto(`/trips/${id}/bookings/new?type=flight`);
    await expect(numberField(page)).toHaveValue("");
    await expect(airportField(endFields(page, "Departure"))).toHaveValue("");
  });

  test("each tap sends one POST of its own", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const sent = trackLookups(page);
    await openFlight(page, id);
    await lookUp(page, "zz 428");
    await expect(panel(page).getByText(FILLED, { exact: true })).toBeVisible();
    await lookupButton(page).click();
    await expect(panel(page).getByText(FILLED, { exact: true })).toBeVisible();
    await expect.poll(() => sent.filter((one) => one.method === "POST").length).toBe(2);
    const posts = sent.filter((one) => one.method === "POST");
    const uuidv7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    for (const post of posts) {
      expect(post.json).toEqual({
        id: expect.stringMatching(uuidv7),
        flightNumber: "ZZ428",
        date: DAY,
      });
      expect(post.key).toBeTruthy();
    }
    const [one, two] = posts.map((post) => String(post.json?.id));
    expect(one).not.toBe(two);
    expect(posts[0]?.key).not.toBe(posts[1]?.key);
    // Each lookup's polls come after its POST and end in its own id.
    const order = sent.map((one) => (one.method === "POST" ? `POST ${one.json?.id}` : one.path));
    const second = order.indexOf(`POST ${two}`);
    expect(second).toBeGreaterThan(0);
    for (const path of order.slice(1, second)) expect(path).toBe(`/v1/flight-lookups/${one}`);
    for (const path of order.slice(second + 1)) expect(path).toBe(`/v1/flight-lookups/${two}`);
    expect(order.slice(1, second).length).toBeGreaterThan(0);
    expect(order.slice(second + 1).length).toBeGreaterThan(0);
  });

  test("two parts looked up at once each fill from their own lookup", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await openFlight(page, id);
    await page.getByRole("button", { name: "Add connection" }).click();
    await fillEnd(page, "Departure", { time: "08:00", airport: "BKK" }, 1);
    const connectionFrom = await allValues(endFields(page, "Departure", 1));
    /** Written legs: the night flight for ZZ428, only an arrival for ZZ900. */
    const NIGHT = {
      departure: side({ airport: "MNL", date: DAY, time: "23:50", tz: MANILA, terminal: "3" }),
      arrival: side({ airport: "HND", date: NEXT_DAY, time: "05:10", tz: TOKYO, terminal: "2" }),
    };
    const ARRIVAL = {
      departure: side({}),
      arrival: side({
        airport: "HKG",
        date: NEXT_DAY,
        time: "13:15",
        tz: HONG_KONG,
        terminal: "1",
      }),
    };
    /** Each lookup's id, by the number its POST sent. */
    const ids = new Map<string, string>();
    await page.route(isLookupPost, (route) => {
      const { id: lookupId, flightNumber } = route.request().postDataJSON() as {
        id: string;
        flightNumber: string;
      };
      ids.set(flightNumber, lookupId);
      return route.fulfill({ status: 202, json: { id: lookupId, status: "queued" } });
    });

    const firstHeld = Promise.withResolvers<void>();
    const firstReached = Promise.withResolvers<void>();
    const secondHeld = Promise.withResolvers<void>();
    const secondReached = Promise.withResolvers<string>();
    const otherHeld = Promise.withResolvers<void>();
    const otherReached = Promise.withResolvers<void>();
    let firstGets = 0;
    /** Polls whose id is neither lookup's. */
    const strays: string[] = [];
    await page.route(isLookupGet, async (route) => {
      const lookupId = new URL(route.request().url()).pathname.split("/").at(-1) ?? "";
      if (lookupId === ids.get("ZZ428")) {
        firstGets += 1;
        if (firstGets === 1) {
          firstReached.resolve();
          await firstHeld.promise;
          await route.fulfill({
            json: { id: lookupId, status: "running" },
            headers: { "Retry-After": "1" },
          });
          return;
        }
        secondReached.resolve(lookupId);
        await secondHeld.promise;
        await route.fulfill({ json: { id: lookupId, ...done([NIGHT]) } });
        return;
      }
      if (lookupId !== ids.get("ZZ900")) {
        strays.push(lookupId);
        await route.fulfill({ status: 404, json: { code: "not_found" } });
        return;
      }
      otherReached.resolve();
      await otherHeld.promise;
      await route.fulfill({ json: { id: lookupId, ...done([ARRIVAL]) } });
    });
    await lookUp(page, "ZZ428");
    await firstReached.promise;
    await lookUp(page, "ZZ900", NEXT_DAY, 1);
    await otherReached.promise;
    firstHeld.resolve();
    expect(await secondReached.promise).toBe(ids.get("ZZ428"));
    await expect(panel(page, 1).getByText("Looking up ZZ900", { exact: true })).toBeVisible();
    secondHeld.resolve();
    await expect(panel(page).getByText(FILLED, { exact: true })).toBeVisible();
    otherHeld.resolve();
    await expect(panel(page, 1).getByText(FILLED_SOME, { exact: true })).toBeVisible();

    await expectEnd(endFields(page, "Departure"), {
      airport: "MNL",
      date: DAY,
      time: "23:50",
      terminal: "3",
      zone: "Manila time",
      name: NAIA,
    });
    await expectEnd(endFields(page, "Arrival"), {
      airport: "HND",
      date: NEXT_DAY,
      time: "05:10",
      terminal: "2",
      zone: "Tokyo time",
      name: HANEDA,
    });
    await expect(endFields(page, "Departure", 1).getByLabel("Date")).toHaveValue(NEXT_DAY);
    const typedDeparture = [...connectionFrom];
    typedDeparture[0] = NEXT_DAY;
    expect(await allValues(endFields(page, "Departure", 1))).toEqual(typedDeparture);
    await expectEnd(endFields(page, "Arrival", 1), {
      airport: "HKG",
      date: NEXT_DAY,
      time: "13:15",
      terminal: "1",
      zone: "Hong Kong time",
      name: CHEK_LAP_KOK,
    });
    expect(strays).toEqual([]);
  });

  test("the lookup is offered on flight parts only, and nothing is sent until it is pressed", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const saved = newBooking("Saved flight");
    await device.change(id, saved);
    const sent = trackLookups(page);
    await page.clock.install();
    /** A minute of the page's time passes with the form open, and nothing has been sent. */
    const nothingSent = async (what: string) => {
      await settle(page);
      await page.clock.runFor(60_000);
      await settle(page);
      expect(sent, what).toEqual([]);
    };
    await openFlight(page, id);
    await expect(lookupButton(page)).toBeVisible();
    await page.getByRole("button", { name: "Add connection" }).click();
    await page.getByRole("button", { name: "Add return" }).click();
    for (const nth of [0, 1, 2]) await expect(lookupButton(page, nth)).toBeVisible();
    await expect(page.locator("[data-part]")).toHaveCount(3);
    await expect(page.getByRole("button", { name: "Look up flight" })).toHaveCount(3);
    await numberField(page, 1).fill("ZZ428");
    await fillEnd(page, "Departure", { date: DAY, time: "23:50", airport: "MNL" }, 1);
    await nothingSent("a new flight");

    await page.goto(`/trips/${id}/bookings/${saved.id}/edit`);
    await expect(numberField(page)).toHaveValue("ZZ 428");
    await expect(page.getByRole("button", { name: "Look up flight" })).toHaveCount(1);
    await numberField(page).fill("ZZ500");
    await nothingSent("an edited flight");

    for (const type of ["train", "hotel"]) {
      await page.goto(`/trips/${id}/bookings/new?type=${type}&day=2027-10-05`);
      await page.getByLabel("Title").fill(`A ${type}`);
      await expect(page.locator("[data-part]")).toHaveCount(1);
      await expect(page.getByRole("button", { name: "Look up flight" })).toHaveCount(0);
      if (type === "train") await page.getByLabel("Train number (optional)").fill("ZZ428");
      await endFields(page, type === "train" ? "Departure" : "Check-in")
        .getByLabel("Date")
        .fill(DAY);
      await nothingSent(`a ${type}`);
    }
    await page.waitForTimeout(500);
    expect(sent).toEqual([]);
  });

  test("the source's line shows with a result and with the choice of legs, as the server sent it", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    /** Written answers, the POST's included, with the made-up line and `url` as its address. */
    const answer = async (number: string, url: string | null) => {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      const legs = number === "ZZ428" ? [FIRST_LEG] : [FIRST_LEG, SECOND_LEG];
      await answerLookups(page, { body: done(legs, { attributionUrl: url }) });
    };
    await openFlight(page, id);
    for (const [number, view] of [
      ["ZZ428", part(page).locator("[data-lookup]")],
      ["ZZ500", part(page).getByRole("group", { name: "Which flight?" })],
    ] as const) {
      await answer(number, LINK);
      await lookUp(page, number);
      const link = view.getByRole("link", { name: LINE, exact: true });
      await expect(link, number).toBeVisible();
      await expect(link).toHaveAttribute("href", LINK);
      await expect(link).toHaveAttribute("target", "_blank");
      await expect(link).toHaveAttribute("rel", /(^|\s)noopener(\s|$)/);

      await answer(number, null);
      await lookupButton(page).click();
      await expect(view.getByText(LINE, { exact: true }), number).toBeVisible();
      // Plain text: no link, and no anchor of any kind.
      await expect(view.getByRole("link"), number).toHaveCount(0);
      await expect(part(page).locator("a"), number).toHaveCount(0);
    }
  });

  test("a fill clears the error of a field it fills", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await openFlight(page, id);
    const [from, to] = [endFields(page, "Departure"), endFields(page, "Arrival")];
    const [leave, land] = [
      from.getByLabel("Time", { exact: true }),
      to.getByLabel("Time", { exact: true }),
    ];
    const HALF = "Enter the whole time, or delete all of it";
    // Half of each time, then Save marks both.
    for (const time of [leave, land]) {
      await time.focus();
      await page.keyboard.type("07");
      await expect(time).toHaveValue("");
    }
    await numberField(page).fill("ZZ900");
    await from.getByLabel("Date").fill(DAY);
    await save(page).click();
    await expect(leave).toHaveAccessibleDescription(HALF);
    await expect(land).toHaveAccessibleDescription(HALF);
    // ZZ900 gives the arrival's time, not the departure's: only the arrival's message goes.
    await lookupButton(page).click();
    await expect(panel(page).getByText(FILLED_SOME, { exact: true })).toBeVisible();
    await expect(land).toHaveValue("13:15");
    await expect(land).toHaveAccessibleDescription("");
    await expect(land).not.toHaveAttribute("aria-invalid", "true");
    await expect(leave).toHaveAccessibleDescription(HALF);
    expect(writes).toEqual([]);
  });

  test("a fill closes a Change pressed for the airport before, and the new zone shows as text", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await openFlight(page, id);
    const from = endFields(page, "Departure");
    const search = from.getByRole("combobox", { name: "Departure time zone", exact: true });
    await fillEnd(page, "Departure", { airport: "BKK" });
    await expect(from.getByText("Bangkok time", { exact: true })).toBeVisible();
    await from.getByRole("button", { name: "Change", exact: true }).click();
    await expect(search).toBeVisible();
    await lookUp(page, "ZZ428");
    await expect(panel(page).getByText(FILLED, { exact: true })).toBeVisible();
    await expect(airportField(from)).toHaveValue("MNL");
    await expect(search).toHaveCount(0);
    await expect(from.getByText("Manila time", { exact: true })).toBeVisible();
  });

  test("busyToday shows the allowance line", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await openFlight(page, id);
    /** The lines of the result, of the choice's foot, and of the message, in order. */
    const result = panel(page).locator(":scope > div:not([role=group])").locator("p, a");
    const choice = part(page)
      .getByRole("group", { name: "Which flight?" })
      .locator(":scope > div")
      .locator("p, a");
    const said = message(page).locator("p");
    const busy = part(page).getByText(BUSY, { exact: true });
    for (const [what, body, block, lines] of [
      ["a result", done([FIRST_LEG], { busyToday: true }), result, [FILLED, LINE, BUSY]],
      [
        "a choice of legs",
        done([FIRST_LEG, SECOND_LEG], { busyToday: true }),
        choice,
        [LINE, BUSY],
      ],
      ["not found", failed("not_found", true), said, [NOT_FOUND, BUSY]],
      ["a result on a quiet day", done([FIRST_LEG]), result, [FILLED, LINE]],
      ["a choice on a quiet day", done([FIRST_LEG, SECOND_LEG]), choice, [LINE]],
      ["not found on a quiet day", failed("not_found"), said, [NOT_FOUND]],
      ["paused", failed("limit_reached", true), said, [PAUSED]],
    ] as const) {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await answerLookups(page, { body });
      await lookUp(page, "ZZ428");
      await expect(block, what).toHaveText([...lines]);
      // Nowhere else on the part.
      await expect(busy, what).toHaveCount((lines as readonly string[]).includes(BUSY) ? 1 : 0);
    }
  });
});
