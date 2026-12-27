import { BookingType } from "@whenture/contracts";
import {
  addPlace,
  airportField,
  airportsArrived,
  bookingCard,
  bookingCards,
  bookingsPath,
  changesPath,
  endFields,
  exampleTrip,
  expect,
  expectContrast,
  expectTouchable,
  isLookupGet,
  isTripWrite,
  lookupButton,
  newBooking,
  newStop,
  PHONE,
  revealed,
  tabTo,
  test,
} from "./support.ts";

test.use(PHONE);

const FLIGHT = "Manila to Tokyo";
const ESTIMATE = { amountMinor: 2_000_000, currency: "PHP", basis: "per_group" } as const;

test.describe("usable by touch and keyboard, and labelled", () => {
  test("every control is named and big enough, and every colour readable, on every screen", async ({
    page,
    device,
  }) => {
    test.setTimeout(120_000);
    const check = async (screen: string) => {
      await expectTouchable(page, screen);
      await expectContrast(page, screen);
    };
    const id = await device.create(exampleTrip());
    const landing = newStop("Landing", { kind: "flight" });
    const flight = newBooking(FLIGHT, {
      stopIds: [landing.id],
      provider: "Example Air",
      confirmationCode: "TEST42",
      price: { amountMinor: 4_100_000, currency: "PHP" },
      note: "Seats 32A and 32B",
    });
    const late = newBooking("Flight home", {
      status: "confirmed",
      parts: [
        {
          start: { date: "2027-10-12", time: "23:00", tz: "Asia/Bangkok", airport: "BKK" },
          end: { date: "2027-10-13", time: "03:20", tz: "Asia/Manila", airport: "MNL" },
        },
      ],
    });
    const cancelled = newBooking("Old flight");
    await device.change(
      id,
      landing,
      newStop("Estimated flight", { kind: "flight", costInput: ESTIMATE }),
      flight,
      late,
      cancelled,
      { type: "booking.update", bookingId: cancelled.id, status: "cancelled" },
    );

    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(page.getByRole("link", { name: "Booked, Landing" })).toBeVisible();
    await check("day");
    await page.goto(`/trips/${id}/bookings`);
    await expect(page.getByText("Outside your trip dates")).toBeVisible();
    await expect(bookingCards(page)).toHaveCount(3);
    await check("list");
    await page.goto(`/trips/${id}/bookings/${cancelled.id}`);
    await page.getByRole("button", { name: "Restore" }).click();
    await expect(page.getByText("Choose its planned stops again")).toBeVisible();
    await check("restored booking");

    await page.goto(`/trips/${id}/bookings/${flight.id}`);
    await expect(page.getByRole("button", { name: "Confirm" })).toBeVisible();
    await check("one booking");
    for (const name of ["Cancel booking", "Remove"]) {
      await page.getByRole("button", { name, exact: true }).click();
      await revealed(page.getByRole("dialog"));
      await check(`${name} question`);
      await page.getByRole("button", { name: "Keep it" }).click();
    }

    await page.goto(`/trips/${id}/bookings/new`);
    await expect(page.getByRole("link", { name: "Flight" })).toBeVisible();
    await check("choosing the type");
    for (const type of BookingType.options) {
      await page.goto(`/trips/${id}/bookings/new?type=${type}`);
      const save = page.getByRole("button", { name: "Save", exact: true });
      await expect(save).toBeVisible();
      const another = page.getByRole("button", { name: "Add connection" });
      if (type === "flight") {
        await another.click();
        await page.getByLabel("Total price").fill("41,000");
        await expect(page.getByText(/may count alongside/)).toBeVisible();
      }
      const end = page.getByRole("button", { name: "Add an end" });
      if ((await end.count()) > 0) await end.click();
      await save.click();
      await expect(page.getByText("Enter a title")).toBeVisible();
      await check(`${type} form, with mistakes`);

      const zones = page.getByRole("combobox", { name: /time zone$/ });
      const names = await zones.evaluateAll((fields) =>
        fields
          .filter((field) => field.matches("input"))
          .map((field) =>
            (field.getAttribute("aria-labelledby") ?? "")
              .split(" ")
              .map((label) => document.getElementById(label)?.textContent)
              .join(" "),
          ),
      );
      await expect(addPlace(page.locator("form")), type).toHaveCount(type === "flight" ? 4 : 0);
      if (type === "flight") {
        await addPlace(endFields(page, "Arrival")).click();
        await check("flight form, with an airport's name and address");
      }

      expect(names.length, type).toBe({ flight: 4, hotel: 1 }[type as string] ?? 2);
      expect(new Set(names).size, `${type}: ${names}`).toBe(names.length);
    }
  });

  test("the notices on a booking are readable and big enough", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking(FLIGHT);
    await device.change(id, flight);
    await page.goto(`/trips/${id}/bookings/${flight.id}`);
    await page.route(changesPath(id), (route) => route.abort());
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByText("We can't tell if this was saved")).toBeVisible();
    await expectTouchable(page, "confirm, unknown");
    await expectContrast(page, "confirm, unknown");
  });

  test("a flight can be added and confirmed by keyboard alone", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}?day=2027-10-04`);
    const press = (key: string) => page.keyboard.press(key);
    await tabTo(page, page.getByRole("link", { name: "Add booking" }));
    await press("Enter");
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    await tabTo(page, page.getByRole("link", { name: "Flight" }));
    await press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Add flight" })).toBeFocused();
    await tabTo(page, page.getByLabel("Title"));
    await page.keyboard.type(FLIGHT);
    for (const [words, date, time, zone, airport] of [
      ["Departure", "10042027", "1150PM", "Asia/Manila", "MNL"],
      ["Arrival", "10052027", "0510AM", "Asia/Tokyo", "HND"],
    ] as const) {
      const end = endFields(page, words);
      await tabTo(page, end.getByLabel("Date"));
      await page.keyboard.type(date);
      await tabTo(page, end.getByLabel("Time", { exact: true }));
      await page.keyboard.type(time);
      const field = page.getByRole("combobox", { name: `${words} time zone`, exact: true });
      await tabTo(page, field);
      await page.keyboard.type(zone.split("/")[1] ?? "");
      await revealed(page.getByRole("option", { name: zone, exact: true }));
      await press("ArrowDown");
      await press("Enter");
      await expect(field).toHaveValue(zone);
      await tabTo(page, airportField(end));
      await page.keyboard.type(airport);
    }
    await press("Enter");
    await expect(page.getByRole("status")).toHaveText(`Added ${FLIGHT}`);
    await expect(page.getByRole("heading", { level: 1, name: FLIGHT })).toBeFocused();
    await tabTo(page, page.getByRole("button", { name: "Confirm" }));
    await press("Enter");
    await expect(page.getByRole("status")).toHaveText(`Confirmed ${FLIGHT}`);
    await expect(page.getByRole("link", { name: "Edit" })).toBeFocused();
    const [stored, ...others] = await device.bookings(id);
    expect(others).toEqual([]);
    expect(stored).toMatchObject({
      status: "confirmed",
      parts: [
        {
          start: { date: "2027-10-04", time: "23:50", tz: "Asia/Manila", airport: "MNL" },
          end: { date: "2027-10-05", time: "05:10", tz: "Asia/Tokyo", airport: "HND" },
        },
      ],
    });
  });

  test("a failed check focuses the first bad field, with its message linked", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}/bookings/new?type=flight`);
    const save = page.getByRole("button", { name: "Save", exact: true });
    await page.getByLabel("Title").fill(FLIGHT);
    await save.click();
    const departure = endFields(page, "Departure");
    await expect(departure.getByLabel("Date")).toBeFocused();
    await expect(departure.getByLabel("Date")).toHaveAccessibleDescription("Choose the date");
    await departure.getByLabel("Date").fill("2027-10-04");
    await departure.getByLabel("Time", { exact: true }).fill("23:50");
    await save.click();
    const zone = page.getByRole("combobox", { name: "Departure time zone", exact: true });
    await expect(zone).toBeFocused();
    await expect(zone).toHaveAccessibleDescription("Choose a time zone");
  });

  test("an airport's name and address wait behind a button, unless they are filled", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking(FLIGHT, {
      parts: [
        {
          start: {
            date: "2027-10-04",
            time: "23:50",
            tz: "Asia/Manila",
            airport: "MNL",
            address: "1 Example Road",
          },
          end: { date: "2027-10-05", time: "05:10", tz: "Asia/Tokyo", airport: "HND" },
        },
      ],
    });
    await device.change(id, flight);
    await page.goto(`/trips/${id}/bookings/${flight.id}/edit`);
    const [departure, arrival] = [endFields(page, "Departure"), endFields(page, "Arrival")];

    // One of the two is enough. Emptying it doesn't take the field away.
    await expect(departure.getByLabel("Airport name")).toHaveValue("");
    await departure.getByLabel("Address").fill("");
    await expect(departure.getByLabel("Address")).toBeFocused();
    await expect(addPlace(departure)).toHaveCount(0);

    await expect(arrival.getByLabel("Airport name")).toHaveCount(0);
    await expect(arrival.getByLabel("Address")).toHaveCount(0);
    expect((await addPlace(arrival).boundingBox())?.height).toBeGreaterThanOrEqual(44);
    // On an iPhone a tap doesn't focus the button it lands on.
    await page.evaluate(() => {
      document.addEventListener("mousedown", (event) => event.preventDefault(), true);
    });
    await addPlace(arrival).tap();
    await expect(arrival.getByLabel("Airport name")).toBeFocused();
    await expect(arrival.getByLabel("Address")).toBeVisible();

    // Cancel deletes what was typed, so the form opens again from the stored booking.
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.goto(`/trips/${id}/bookings/${flight.id}/edit`);
    await tabTo(page, addPlace(arrival));
    await page.keyboard.press("Enter");
    await expect(arrival.getByLabel("Airport name")).toBeFocused();
    await expect(departure.getByLabel("Address")).toHaveValue("1 Example Road");
  });

  test("the flight lookup works by touch and by keyboard and is announced", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes: string[] = [];
    page.on("request", (request) => {
      if (isTripWrite(request)) writes.push(request.url());
    });
    await page.goto(`/trips/${id}/bookings/new?type=flight`);
    await page.getByLabel("Title").fill(FLIGHT);
    await airportsArrived(page);
    const part = page.locator("[data-part]");
    const said = part.locator("[data-airport-said]");
    const button = lookupButton(page);
    const legs = part.locator("[data-leg]");
    const none = part.getByRole("button", { name: "None of these", exact: true });
    const [from, to] = [endFields(page, "Departure"), endFields(page, "Arrival")];
    await page.getByLabel("Flight number (optional)").fill("ZZ500");
    await from.getByLabel("Date").fill("2027-10-04");
    await expect(said).toHaveAttribute("aria-live", "polite");

    // By touch: running, then the choice, then the chosen leg fills. Each state is read out.
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    await page.route(isLookupGet, async (route) => {
      reached.resolve();
      await held.promise;
      await route.continue().catch(() => undefined);
    });
    await button.tap();
    await reached.promise;
    await expect(said).toHaveText("Looking up ZZ500");
    // A changed number drops it and its sentence, so the same lookup started again is read again.
    const number = page.getByLabel("Flight number (optional)");
    await number.fill("ZZ501");
    await expect(said).toHaveText("");
    await number.fill("ZZ500");
    await button.tap();
    await expect(said).toHaveText("Looking up ZZ500");
    held.resolve();
    await page.unrouteAll({ behavior: "wait" });
    await expect(said).toHaveText("Which flight? 2 flights found.");
    await expect(legs).toHaveCount(2);
    await expectTouchable(page, "flight lookup, choice", part);
    await legs.nth(0).tap();
    await expect(said).toHaveText("Filled from flight data. Check the times.");
    await expect(airportField(to)).toHaveValue("HKG");
    await page.getByLabel("Flight number (optional)").fill("ZZ404");
    await button.tap();
    await expect(said).toHaveText(
      "No flight found for that number and date. Fill in the details by hand.",
    );
    await expectTouchable(page, "flight lookup, message", part);

    // By keyboard: Enter and Space press the button, a row and None of these; nothing is saved.
    await page.getByLabel("Flight number (optional)").fill("ZZ500");
    await tabTo(page, button);
    await page.keyboard.press("Enter");
    await expect(legs).toHaveCount(2);
    await tabTo(page, legs.nth(1));
    await page.keyboard.press("Enter");
    await expect(legs).toHaveCount(0);
    await expect(airportField(from)).toHaveValue("HKG");
    await expect(airportField(to)).toHaveValue("NRT");
    await expect(button).toBeFocused();
    await page.keyboard.press(" ");
    await expect(legs).toHaveCount(2);
    await tabTo(page, legs.nth(0));
    await page.keyboard.press("Enter");
    await expect(legs).toHaveCount(0);
    await expect(airportField(from)).toHaveValue("MNL");
    await expect(from.getByLabel("Time", { exact: true })).toHaveValue("09:40");
    await expect(airportField(to)).toHaveValue("HKG");
    await expect(to.getByLabel("Time", { exact: true })).toHaveValue("11:55");
    await expect(button).toBeFocused();
    await page.keyboard.press(" ");
    await expect(legs).toHaveCount(2);
    await tabTo(page, none);
    await page.keyboard.press(" ");
    await expect(legs).toHaveCount(0);
    // The question's sentence goes with it.
    await expect(said).toHaveText("");
    await expect(airportField(to)).toHaveValue("HKG");
    await expect(button).toBeFocused();
    await page.waitForTimeout(500);
    expect(writes).toEqual([]);
  });

  test("a question holds focus, and leaving it gives it back to its button", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking(FLIGHT);
    await device.change(id, flight);
    await page.goto(`/trips/${id}/bookings/${flight.id}`);
    for (const name of ["Cancel booking", "Remove"]) {
      const opener = page.getByRole("button", { name, exact: true });
      const dialog = page.getByRole("dialog");
      await opener.click();
      for (const key of ["Tab", "Shift+Tab"]) {
        for (let presses = 0; presses < 5; presses++) {
          await page.keyboard.press(key);
          expect(
            await dialog.evaluate((element) => element.contains(document.activeElement)),
            `${name}: ${key} ${presses}`,
          ).toBe(true);
        }
      }
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(opener, `${name}, Escape`).toBeFocused();
    }
  });

  test("a question opened and left by touch gives focus back to its button", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking(FLIGHT);
    await device.change(id, flight);
    const open = async () => {
      await page.goto(`/trips/${id}/bookings/${flight.id}`);
      await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
      // On an iPhone a tap doesn't focus the button it lands on.
      await page.evaluate(() => {
        document.addEventListener("mousedown", (event) => event.preventDefault(), true);
      });
    };
    const ask = async (name: string) => {
      const opener = page.getByRole("button", { name, exact: true });
      const dialog = page.getByRole("dialog");
      await opener.tap();
      await revealed(dialog);
      await dialog.getByRole("button", { name: "Keep it" }).tap();
      await expect(dialog).toHaveCount(0);
      await expect(opener, name).toBeFocused();
    };
    await open();
    await ask("Cancel booking");
    await ask("Remove");
    await device.change(id, {
      type: "booking.update",
      bookingId: flight.id,
      status: "cancelled",
    });
    await open();
    await ask("Remove");
  });

  test("a booking that only a later Refresh brings gets focus on its title", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}/bookings/new?type=other&day=2027-10-05`);
    await page.getByLabel("Title").fill("Rail pass");
    // Only the read after the save fails, so the booking's page opens without its booking.
    await page.route(bookingsPath(id), (route) => route.abort());
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const refresh = page.getByRole("button", { name: "Refresh" });
    await expect(refresh).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(0);
    await page.unrouteAll({ behavior: "wait" });
    await refresh.click();
    await expect(page.getByRole("heading", { level: 1, name: "Rail pass" })).toBeFocused();
  });

  test("after an add, a cancellation and a removal, focus is where the traveler is", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const [one, two, three] = [newBooking("One"), newBooking("Two"), newBooking("Three")];
    for (const booking of [one, two, three]) await device.change(id, booking);
    const order = (await device.bookings(id)).map((booking) => booking.title);
    await page.goto(`/trips/${id}/bookings/new?type=other&day=2027-10-12`);
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    await page.getByLabel("Title").fill("Rail pass");
    await page.getByRole("button", { name: "Save", exact: true }).tap();
    await expect(page.getByRole("heading", { level: 1, name: "Rail pass" })).toBeFocused();
    await expect(page.getByRole("status")).toHaveText("Added Rail pass");

    await page.getByRole("button", { name: "Cancel booking" }).tap();
    await revealed(page.getByRole("dialog"));
    await page.getByRole("dialog").getByRole("button", { name: "Cancel booking" }).tap();
    await expect(page.getByRole("status")).toHaveText("Cancelled Rail pass");
    await expect(page.getByRole("button", { name: "Restore" })).toBeFocused();
    const remove = async (name: string) => {
      await page.getByRole("button", { name: "Remove", exact: true }).tap();
      await revealed(page.getByRole("dialog"));
      await page.getByRole("dialog").getByRole("button", { name: "Remove" }).tap();
      await expect(page.getByRole("status")).toHaveText(`Removed ${name}`);
      await expect(bookingCard(page, name)).toHaveCount(0);
    };
    const focused = (name: string) =>
      expect(bookingCard(page, name).getByRole("link"), name).toBeFocused();
    // The last one on the list: the one before it. Then the first: the one after it.
    await remove("Rail pass");
    await focused(order[2] ?? "");
    await bookingCard(page, order[0] ?? "").tap();
    await remove(order[0] ?? "");
    await focused(order[1] ?? "");
    await page.keyboard.press("Enter");
    await remove(order[1] ?? "");
    await focused(order[2] ?? "");
    await page.keyboard.press("Enter");
    await remove(order[2] ?? "");
    await expect(page.getByText("No bookings yet")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: "All bookings" })).toBeFocused();
  });
});
