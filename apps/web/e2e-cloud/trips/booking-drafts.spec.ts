import type { Page } from "@playwright/test";
import {
  accountButton,
  signOut as signOutFromMenu,
  startSignIn,
  type Traveler,
} from "../helpers.ts";
import {
  addPlace,
  airportField,
  airportsArrived,
  changeIn,
  changesPath,
  chooseZone,
  endFields,
  exampleTrip,
  expect,
  expectContrast,
  expectTouchable,
  isAirportTable,
  isLookupGet,
  isTripWrite,
  lookupButton,
  loseNextAnswer,
  newBooking,
  newStop,
  OtherDevice,
  PHONE,
  tabTo,
  test,
  trackWrites,
  tripTravelers,
  tryAgain,
  type Write,
} from "./support.ts";

test.use(PHONE);

/*
 * The booking forms keep what was typed in this tab's session storage, as the trip forms do
 * (drafts.spec.ts). Both forms are pages, so a reload or a new sign-in opens them again.
 */

const RESTORED = "Restored what you typed";
const UNKNOWN = "We can't tell if this was saved";
const FLIGHT = "Manila to Tokyo";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const save = (page: Page) => button(page, "Save");
const heading = (page: Page) => page.getByRole("heading", { level: 1 });
const title = (page: Page) => page.getByLabel("Title");
const restored = (page: Page) => page.getByText(RESTORED);

interface Kept {
  opened: Record<string, unknown>;
  values: Record<string, unknown>;
  pending: { key: string; request: { body: unknown }; firstSentAt: number } | null;
}

/** Every draft in this tab, by slot. */
const slots = (page: Page): Promise<Record<string, Kept>> =>
  page.evaluate(
    () => JSON.parse(window.sessionStorage.getItem("whenture.drafts") ?? "{}").forms ?? {},
  );
/** Everything this tab keeps, as text. */
const tab = (page: Page) => page.evaluate(() => JSON.stringify({ ...window.sessionStorage }));

const addSlot = (tripId: string, type: string) => `trip/${tripId}/booking/new/${type}`;
const editSlot = (tripId: string, bookingId: string) => `trip/${tripId}/booking/${bookingId}/edit`;
const addForm = (tripId: string, type: string, day?: string) =>
  `/trips/${tripId}/bookings/new?type=${type}${day === undefined ? "" : `&day=${day}`}`;
const editForm = (tripId: string, bookingId: string) =>
  `/trips/${tripId}/bookings/${bookingId}/edit`;

async function expectNoSlot(page: Page, slot: string, message: string): Promise<void> {
  await expect.poll(async () => Object.keys(await slots(page)), message).not.toContain(slot);
}

/** The sign-in runs out: the next request gets the API's own 401. */
const expireSignIn = (page: Page) => page.context().clearCookies();

/** Signs in on the sign-in screen and comes back to the same address. */
async function signInAgain(page: Page, who: Traveler = tripTravelers().everyday): Promise<void> {
  const here = page.url();
  await startSignIn(page);
  await page.getByRole("button", { name: `Sign in as ${who.name}` }).click();
  await page.waitForURL(here);
  await expect(accountButton(page)).toBeVisible();
}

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

/** A return flight with every field filled, the airport details included. */
async function fillReturnFlight(page: Page): Promise<void> {
  await title(page).fill("Manila to Tokyo and back");
  await page.getByLabel("Booked with").fill("Example Air");
  await page.getByLabel("Confirmation code").fill("TEST42");
  await page.getByLabel("Flight number").fill("ZZ 428");
  await airportsArrived(page);
  await fillEnd(page, "Departure", {
    date: "2027-10-04",
    time: "23:50",
    airport: "MNL",
    terminal: "3",
    name: "Example Manila Airport",
    address: "1 Example Road, Manila",
  });
  await fillEnd(page, "Arrival", {
    date: "2027-10-05",
    time: "05:10",
    airport: "HND",
    terminal: "2",
    name: "Example Tokyo Airport",
    address: "2 Example Road, Tokyo",
  });
  await button(page, "Add return").click();
  await page.getByLabel("Flight number").nth(1).fill("ZZ 429");
  await fillEnd(page, "Departure", { date: "2027-10-12", time: "09:00", terminal: "2" }, 1);
  await fillEnd(page, "Arrival", { date: "2027-10-12", time: "13:30", terminal: "1" }, 1);
  await page.getByLabel("Total price").fill("41,000.50");
  await page.getByLabel("Currency").fill("USD");
  await page.getByLabel("Already paid").check();
  await page.getByLabel("Note").fill("Seats 32A and 32B");
  await page.getByLabel("Status").selectOption("Confirmed");
}

/** A hotel in Bangkok, linked to the trip's two free stops. */
async function fillHotel(page: Page): Promise<void> {
  await title(page).fill("Example Hotel");
  await page.getByLabel("Booked with").fill("Example Rooms");
  await fillEnd(page, "Check-in", {
    time: "15:00",
    name: "Example Hotel",
    address: "3 Example St",
  });
  await fillEnd(page, "Check-out", { date: "2027-10-11" });
  await page.getByLabel("Total price").fill("12,000");
  await page.getByLabel("Temple visit").check();
  await page.getByLabel("Night market").check();
}

/** Every value on the form, in order: what the traveler sees. */
const fieldsOf = (page: Page) =>
  page
    .locator("form")
    .evaluate((form) =>
      [...form.querySelectorAll<HTMLInputElement>("input, select, textarea")].map((field) =>
        field.type === "checkbox" ? String(field.checked) : field.value,
      ),
    );

/** The example trip with two free stops in Bangkok. */
async function tripWithStops(device: OtherDevice) {
  const id = await device.create(exampleTrip());
  const temple = newStop("Temple visit", { date: "2027-10-09" });
  const market = newStop("Night market", { date: "2027-10-10" });
  await device.change(id, temple, market);
  return { id, stopIds: [temple.id, market.id] };
}

/** The example trip with the night flight on it. */
async function tripWithFlight(device: OtherDevice) {
  const id = await device.create(exampleTrip());
  const flight = newBooking(FLIGHT);
  await device.change(id, flight);
  return { id, bookingId: flight.id };
}

/** A write's whole body as the API got it, without the booking id that each Save makes anew. */
const bodyWithoutId = (write: Write | undefined) => {
  const { id: _id, ...change } = changeIn(write);
  return { ...write?.json, changes: [change] };
};

/** The address of a booking's page, whole: no query or fragment may come with it. */
const bookingPage = (page: Page, tripId: string, bookingId: string) =>
  new URL(`/trips/${tripId}/bookings/${bookingId}`, page.url()).href;

test.describe("typed input survives a reload", () => {
  for (const { type, day, fill } of [
    { type: "flight", day: undefined, fill: fillReturnFlight },
    { type: "hotel", day: "2027-10-09", fill: fillHotel },
  ]) {
    test(`a ${type} comes back whole, and sends what it would have sent`, async ({
      page,
      device,
    }) => {
      const { id } = await tripWithStops(device);
      const writes = trackWrites(page);
      const url = addForm(id, type, day);

      // Without a reload, the request is caught before it reaches the API.
      await page.goto(url);
      await fill(page);
      await page.route(changesPath(id), (route) => route.abort());
      await save(page).click();
      await expect(page.getByText(UNKNOWN)).toBeVisible();
      await page.unrouteAll({ behavior: "wait" });
      await page.evaluate(() => window.sessionStorage.clear());
      expect(await device.bookings(id)).toEqual([]);

      await page.goto(url);
      await expect(restored(page)).toHaveCount(0);
      await fill(page);
      const typed = await fieldsOf(page);
      expect(Object.keys(await slots(page))).toEqual([addSlot(id, type)]);
      await page.reload();
      await expect(restored(page)).toBeVisible();
      if (type === "flight") await airportsArrived(page);
      expect(await fieldsOf(page)).toEqual(typed);
      if (type === "flight") {
        // Shown again, as they were: a return starts where the first flight landed.
        for (const [nth, name] of [
          [0, "Example Manila Airport"],
          [1, "Example Tokyo Airport"],
        ] as const) {
          const there = endFields(page, "Departure", nth);
          await expect(there.getByLabel("Airport name")).toHaveValue(name);
        }
      }
      await save(page).click();
      await expect(heading(page)).toHaveText(
        type === "flight" ? "Manila to Tokyo and back" : "Example Hotel",
      );

      expect(writes).toHaveLength(2);
      expect(writes[1]?.path).toBe(writes[0]?.path);
      expect(bodyWithoutId(writes[1])).toEqual(bodyWithoutId(writes[0]));
      expect(changeIn(writes[1]).type).toBe("booking.add");
      expect(await device.bookings(id)).toHaveLength(1);
    });
  }

  test("each form has its own slot, and an add form keeps the day it was first opened from", async ({
    page,
    device,
  }) => {
    const { id } = await tripWithStops(device);
    const other = await device.create(exampleTrip({ title: "Another trip" }));
    const [one, two] = [newBooking("First flight"), newBooking("Second flight")];
    await device.change(id, one, two);

    await page.goto(addForm(id, "flight"));
    await title(page).fill("A flight draft");
    expect(Object.keys(await slots(page))).toEqual([addSlot(id, "flight")]);

    // Another type, another trip, another booking: each opens on its own.
    await page.goto(addForm(id, "hotel"));
    await expect(title(page)).toHaveValue("");
    await expect(restored(page)).toHaveCount(0);
    await page.goto(addForm(other, "hotel"));
    await expect(title(page)).toHaveValue("");
    await title(page).fill("A hotel elsewhere");
    await page.goto(editForm(id, one.id));
    await expect(title(page)).toHaveValue("First flight");
    await page.getByLabel("Confirmation code").fill("FIRST1");
    await page.goto(editForm(id, two.id));
    await expect(title(page)).toHaveValue("Second flight");
    await expect(page.getByLabel("Confirmation code")).toHaveValue("");
    await expect(restored(page)).toHaveCount(0);
    expect(Object.keys(await slots(page)).sort()).toEqual(
      [addSlot(id, "flight"), addSlot(other, "hotel"), editSlot(id, one.id)].sort(),
    );

    // The first ones are still there.
    await page.goto(addForm(id, "flight"));
    await expect(restored(page)).toBeVisible();
    await expect(title(page)).toHaveValue("A flight draft");
    await page.goto(editForm(id, one.id));
    await expect(restored(page)).toBeVisible();
    await expect(page.getByLabel("Confirmation code")).toHaveValue("FIRST1");
    await page.goto(addForm(other, "hotel"));
    await expect(title(page)).toHaveValue("A hotel elsewhere");

    // Day A is in Tokyo, day B in Bangkok.
    const checkIn = endFields(page, "Check-in");
    const zone = page.getByRole("combobox", { name: "Check-in time zone", exact: true });
    await page.goto(addForm(id, "hotel", "2027-10-05"));
    await title(page).fill("Example Inn");
    await page.goto(addForm(id, "hotel", "2027-10-09"));
    await expect(restored(page)).toBeVisible();
    await expect(checkIn.getByLabel("Date")).toHaveValue("2027-10-05");
    await expect(zone).toHaveValue("Asia/Tokyo");
    await title(page).fill("");
    await expectNoSlot(page, addSlot(id, "hotel"), "after clearing the title");
  });

  test("an edit keeps only what was typed, and another device's change survives", async ({
    page,
    device,
  }) => {
    const { id, bookingId } = await tripWithFlight(device);
    const writes = trackWrites(page);
    await page.goto(editForm(id, bookingId));
    await page.getByLabel("Confirmation code").fill("TEST42");
    await page.getByLabel("Note").fill("Window seats");
    expect(Object.keys(await slots(page))).toEqual([editSlot(id, bookingId)]);
    await device.change(id, { type: "booking.update", bookingId, provider: "Example Air" });

    await page.reload();
    await expect(restored(page)).toBeVisible();
    await expect(page.getByLabel("Confirmation code")).toHaveValue("TEST42");
    await expect(page.getByLabel("Note")).toHaveValue("Window seats");
    await save(page).click();
    await expect(heading(page)).not.toHaveText(/^(Edit|Add) /);
    await expect(page.getByRole("status")).toHaveText(`Saved ${FLIGHT}`);
    expect(writes).toHaveLength(1);
    expect(changeIn(writes[0])).toEqual({
      type: "booking.update",
      bookingId,
      confirmationCode: "TEST42",
      note: "Window seats",
    });
    expect((await device.bookings(id))[0]).toMatchObject({
      provider: "Example Air",
      confirmationCode: "TEST42",
      note: "Window seats",
    });
  });

  test("a restored edit checks its price against the currency it opened with", async ({
    page,
    device,
  }) => {
    // A currency this browser has no name for may stay, as when the form opened. Another device
    // changing it since doesn't make the restored, untouched price wrong.
    const id = await device.create(exampleTrip());
    const flight = newBooking(FLIGHT, { price: { amountMinor: 123_450, currency: "XQZ" } });
    await device.change(id, flight);
    const writes = trackWrites(page);
    await page.goto(editForm(id, flight.id));
    await expect(page.getByLabel("Currency")).toHaveValue("XQZ");
    await page.getByLabel("Confirmation code").fill("TEST42");
    const theirs = { amountMinor: 500_000, currency: "PHP" };
    await device.change(id, { type: "booking.update", bookingId: flight.id, price: theirs });

    await page.reload();
    await expect(restored(page)).toBeVisible();
    await expect(page.getByLabel("Currency")).toHaveValue("XQZ");
    await save(page).click();
    await expect(heading(page)).not.toHaveText(/^(Edit|Add) /);
    await expect(page.getByRole("status")).toHaveText(`Saved ${FLIGHT}`);
    expect(writes).toHaveLength(1);
    expect(changeIn(writes[0])).toEqual({
      type: "booking.update",
      bookingId: flight.id,
      confirmationCode: "TEST42",
    });
    expect((await device.bookings(id))[0]).toMatchObject({
      confirmationCode: "TEST42",
      price: theirs,
    });
  });
});

/**
 * What `slot` held at the moment the page itself called `fetch` for each trip write, read in that same
 * call, before the request leaves. Gives a function that reads them, in order, since the last load.
 */
async function slotAtEachSend(page: Page, slot: string) {
  await page.addInitScript((name) => {
    const seen: unknown[] = [];
    Object.defineProperty(window, "slotAtSend", { value: seen });
    const original = window.fetch;
    window.fetch = (input, init) => {
      const method = input instanceof Request ? input.method : (init?.method ?? "GET");
      const address = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (method === "POST" && address.pathname.startsWith("/v1/trips")) {
        const kept = JSON.parse(window.sessionStorage.getItem("whenture.drafts") ?? "{}");
        seen.push(kept.forms?.[name] ?? null);
      }
      return original(input, init);
    };
  }, slot);
  return () =>
    page.evaluate(() => (window as unknown as { slotAtSend: (Kept | null)[] }).slotAtSend);
}

/** Lets the next trip write reach the API and holds its answer until the page has reloaded. */
async function holdAnswerAcrossReload(page: Page) {
  const applied = Promise.withResolvers<number>();
  const reloaded = Promise.withResolvers<void>();
  let held = false;
  await page.route(
    (address) => address.pathname.startsWith("/v1/trips"),
    async (route) => {
      if (held || !isTripWrite(route.request())) return route.fallback();
      held = true;
      applied.resolve((await route.fetch()).status());
      await reloaded.promise;
      await route.abort("connectionreset").catch(() => undefined);
    },
  );
  return { applied: applied.promise, reloaded: () => reloaded.resolve() };
}

/** The form is back, locked, with the last save's question at the bottom. */
async function expectLocked(page: Page): Promise<void> {
  await expect(restored(page)).toBeVisible();
  await expect(page.getByText("The last save got no answer")).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: UNKNOWN })).toBeVisible();
  await expect(
    page.getByRole("main").locator("input:enabled, select:enabled, textarea:enabled"),
  ).toHaveCount(0);
  await expect(save(page)).toHaveCount(0);
  await expect(button(page, "Close")).toBeVisible();
}

test.describe("flight airports", () => {
  test("a restored flight brings back its airport, zone and name", async ({ page, device }) => {
    const NAIA = "Ninoy Aquino International Airport";
    const HANEDA = "Tokyo International Airport";
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    const [from, to] = [endFields(page, "Departure"), endFields(page, "Arrival")];
    await page.goto(addForm(id, "flight"));
    await title(page).fill(FLIGHT);
    await airportsArrived(page);
    // One side keeps the airport's own zone, the other a different one.
    await fillEnd(page, "Departure", { date: "2027-10-04", time: "23:50", airport: " mnl " });
    await fillEnd(page, "Arrival", { date: "2027-10-05", time: "05:10", airport: "HND" });
    await to.getByRole("button", { name: "Change", exact: true }).click();
    await chooseZone(page, "Arrival time zone", "Asia/Manila");
    const typed = await fieldsOf(page);

    const held = Promise.withResolvers<void>();
    await page.route(isAirportTable, async (route) => {
      await held.promise;
      await route.continue().catch(() => undefined);
    });
    await page.reload();
    await expect(restored(page)).toBeVisible();
    await expect(page.locator("[data-airports]")).toHaveAttribute("data-airports", "loading");
    await expect(addPlace(from)).toBeVisible();
    await expect(from.getByLabel("Airport name")).toHaveCount(0);
    held.resolve();
    await airportsArrived(page);
    await expect(addPlace(from)).toBeVisible();
    await expect(from.getByLabel("Airport name")).toHaveCount(0);
    expect(await fieldsOf(page)).toEqual(typed);
    await expect(airportField(from)).toHaveValue(" mnl ");
    await expect(from.getByText("Manila time", { exact: true })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Arrival time zone" })).toHaveValue(
      "Asia/Manila",
    );
    await addPlace(from).click();
    await expect(from.getByLabel("Airport name")).toHaveValue(NAIA);

    await save(page).click();
    await expect(heading(page)).toHaveText(FLIGHT);
    const blank = { terminal: null, address: null };
    expect(changeIn(writes[0]).parts).toEqual([
      {
        number: null,
        start: {
          date: "2027-10-04",
          time: "23:50",
          tz: "Asia/Manila",
          name: NAIA,
          airport: "MNL",
          ...blank,
        },
        end: {
          date: "2027-10-05",
          time: "05:10",
          tz: "Asia/Manila",
          name: HANEDA,
          airport: "HND",
          ...blank,
        },
      },
    ]);

    // Text that is not a code yet comes back as typed too.
    await page.goto(addForm(id, "flight"));
    await airportField(from).fill("HN");
    await page.reload();
    await expect(restored(page)).toBeVisible();
    await expect(airportField(from)).toHaveValue("HN");
  });

  test("looked-up values come back after a reload, and no lookup is running", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const [from, to] = [endFields(page, "Departure"), endFields(page, "Arrival")];
    const lookingUp = page.locator("[data-lookup]").getByText(/^Looking up/);
    const filled = page.locator("[data-lookup]").getByText(/^Filled/);
    const gets: string[] = [];
    page.on("request", (request) => {
      if (isLookupGet(new URL(request.url()))) gets.push(request.url());
    });

    // A reload after a fill brings back every value, and none of the lookup's lines.
    await page.goto(addForm(id, "flight"));
    await title(page).fill(FLIGHT);
    await airportsArrived(page);
    await page.getByLabel("Flight number (optional)").fill("ZZ428");
    await from.getByLabel("Date").fill("2027-10-04");
    await lookupButton(page).click();
    await expect(filled).toHaveText("Filled from flight data. Check the times.");
    const looked = await fieldsOf(page);
    const filledGets = gets.length;
    await page.reload();
    await expect(restored(page)).toBeVisible();
    await airportsArrived(page);
    expect(await fieldsOf(page)).toEqual(looked);
    await expect(from.getByText("Manila time", { exact: true })).toBeVisible();
    await expect(to.getByText("Tokyo time", { exact: true })).toBeVisible();
    await expect(airportField(from)).toHaveValue("MNL");
    await expect(from.getByLabel("Time", { exact: true })).toHaveValue("23:50");
    await expect(from.getByLabel("Terminal")).toHaveValue("3");
    await expect(airportField(to)).toHaveValue("HND");
    await expect(to.getByLabel("Date")).toHaveValue("2027-10-05");
    await expect(to.getByLabel("Time", { exact: true })).toHaveValue("05:10");
    await expect(to.getByLabel("Terminal")).toHaveValue("2");
    await expect(filled).toHaveCount(0);
    await page.waitForTimeout(1_000);
    expect(gets).toHaveLength(filledGets);

    // A reload while a poll is held: nothing is running afterwards, and the button works.
    await page.goto(addForm(id, "flight"));
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.goto(addForm(id, "flight"));
    await title(page).fill(FLIGHT);
    await airportsArrived(page);
    await page.getByLabel("Flight number (optional)").fill("ZZ900");
    await from.getByLabel("Date").fill("2027-10-04");
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    await page.route(isLookupGet, async (route) => {
      reached.resolve();
      await held.promise;
      await route.continue().catch(() => undefined);
    });
    await lookupButton(page).click();
    await reached.promise;
    await expect(lookingUp).toHaveText("Looking up ZZ900");
    const before = gets.length;
    await page.reload();
    await expect(restored(page)).toBeVisible();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    held.resolve();
    await airportsArrived(page);
    await page.waitForTimeout(1_000);
    await expect(lookingUp).toHaveCount(0);
    await expect(filled).toHaveCount(0);
    await expect(airportField(to)).toHaveValue("");
    expect(gets).toHaveLength(before);
    await lookupButton(page).click();
    await expect(filled).toHaveText("Filled what the flight data has. Fill in the rest.");
    await expect(airportField(to)).toHaveValue("HKG");
  });
});

test.describe("one save once, across a reload", () => {
  for (const expired of [false, true]) {
    test(`an add${expired ? ", with a 401 on Try again" : ""}`, async ({ page, device }) => {
      const id = await device.create(exampleTrip());
      const before = (await device.bookings(id)).map((booking) => booking.id);
      const slot = addSlot(id, "other");
      const writes = trackWrites(page);
      const atSend = await slotAtEachSend(page, slot);
      await page.goto(addForm(id, "other", "2027-10-05"));
      await title(page).fill("Rail pass");
      const time = endFields(page, "Start").getByLabel("Time (optional)");
      await time.fill("09:00");
      await page.getByLabel("Total price").fill("1,234.50");
      await page.getByLabel("Already paid").check();

      const { applied, reloaded } = await holdAnswerAcrossReload(page);
      await save(page).click();
      expect(await applied).toBe(200);
      const [stored, ...more] = await atSend();
      expect(more).toEqual([]);
      expect(stored?.pending?.key).toBe(writes[0]?.key);
      expect(stored?.pending?.request.body).toEqual(writes[0]?.json);
      await expect(button(page, "Saving")).toBeVisible();
      await page.reload();
      reloaded();
      await page.unrouteAll({ behavior: "wait" });
      await expectLocked(page);
      await expect(title(page)).toHaveValue("Rail pass");
      await expect(time).toHaveValue("09:00");
      await expect(page.getByLabel("Total price")).toHaveValue("1,234.50");
      await expect(page.getByLabel("Already paid")).toBeChecked();
      expect(writes).toHaveLength(1);

      if (expired) {
        await expireSignIn(page);
        await button(page, "Try again").click();
        await signInAgain(page);
        await expectLocked(page);
        expect(writes).toHaveLength(2);
      }
      expect(await tryAgain(page)).toEqual({ status: 200, replayed: "true" });
      const bookingId = String(changeIn(writes[0]).id);
      await expect(heading(page)).not.toHaveText(/^(Edit|Add) /);
      await expect(page.getByRole("status")).toHaveText("Added Rail pass");
      expect(page.url()).toBe(bookingPage(page, id, bookingId));
      expect((await device.bookings(id)).map((booking) => booking.id).sort()).toEqual(
        [...before, bookingId].sort(),
      );
      expect(writes).toHaveLength(expired ? 3 : 2);
      for (const write of writes) expect(write).toEqual(writes[0]);
      await expectNoSlot(page, slot, "after the replay");
    });
  }

  test("an edit, with the booking renamed elsewhere", async ({ page, device }) => {
    const { id, bookingId } = await tripWithFlight(device);
    const slot = editSlot(id, bookingId);
    const writes = trackWrites(page);
    const atSend = await slotAtEachSend(page, slot);
    await page.goto(editForm(id, bookingId));
    await page.getByLabel("Already paid").check();
    await device.change(id, { type: "booking.update", bookingId, title: "Renamed elsewhere" });

    const { applied, reloaded } = await holdAnswerAcrossReload(page);
    await save(page).click();
    expect(await applied).toBe(200);
    const [stored, ...more] = await atSend();
    expect(more).toEqual([]);
    expect(stored?.pending?.key).toBe(writes[0]?.key);
    expect(stored?.pending?.request.body).toEqual(writes[0]?.json);
    const after = await device.bookings(id);
    expect(after[0]).toMatchObject({ title: "Renamed elsewhere", paid: true });
    await page.reload();
    reloaded();
    await page.unrouteAll({ behavior: "wait" });
    await expectLocked(page);
    await expect(title(page)).toHaveValue(FLIGHT);
    await expect(page.getByLabel("Already paid")).toBeChecked();
    expect(writes).toHaveLength(1);

    expect(await tryAgain(page)).toEqual({ status: 200, replayed: "true" });
    await expect(heading(page)).not.toHaveText(/^(Edit|Add) /);
    await expect(page.getByRole("status")).toHaveText(`Saved ${FLIGHT}`);
    expect(page.url()).toBe(bookingPage(page, id, bookingId));
    expect(changeIn(writes[0])).toEqual({ type: "booking.update", bookingId, paid: true });
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect(await device.bookings(id)).toEqual(after);
    await expectNoSlot(page, slot, "after the replay");
  });

  test("a request older than 23 hours offers only Close and sends nothing", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(addForm(id, "other", "2027-10-05"));
    await title(page).fill("Rail pass");
    const { applied } = await loseNextAnswer(page);
    await save(page).click();
    await applied;
    await expect(button(page, "Try again")).toBeVisible();
    const sentAt = (await slots(page))[addSlot(id, "other")]?.pending?.firstSentAt ?? Number.NaN;
    const cutoff = sentAt + 23 * 60 * 60 * 1000;
    // Everything on the form a tap or a key can still reach.
    const enabled = page.locator("form").locator(":is(button, input, select, textarea):enabled");

    // Five minutes before the cutoff it can still be sent again.
    await page.clock.setSystemTime(cutoff - 5 * 60 * 1000);
    await page.reload();
    await expectLocked(page);
    await expect(enabled).toHaveText(["Close", "Try again"]);

    await page.clock.setSystemTime(cutoff + 60 * 1000);
    await page.reload();
    await expect(restored(page)).toBeVisible();
    await expect(
      page.getByRole("alert").filter({ hasText: "It was too long ago to send again" }),
    ).toBeVisible();
    await expect(button(page, "Try again")).toHaveCount(0);
    await expect(save(page)).toHaveCount(0);
    await expect(enabled).toHaveText(["Close"]);
    await page.locator("form").evaluate((found) => (found as HTMLFormElement).requestSubmit());
    await page.waitForTimeout(200);
    expect(writes).toHaveLength(1);
  });
});

test.describe("another traveler", () => {
  test("never sees the draft, and it is deleted once they are confirmed", async ({
    page,
    device,
  }) => {
    const { everyday, fresh } = tripTravelers();
    const id = await device.create(exampleTrip());
    const url = addForm(id, "other", "2027-10-05");
    await page.goto(url);
    await title(page).fill("Rail pass");
    expect(await tab(page)).toContain("Rail pass");

    await expireSignIn(page);
    await page.goto(url);
    await startSignIn(page);
    const me = (address: URL) => address.pathname === "/v1/me";
    const held = Promise.withResolvers<void>();
    const confirm = Promise.withResolvers<void>();
    let holding = false;
    // Every trip or booking read that starts while the new traveler is still unconfirmed.
    const early: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (holding && pathname.startsWith("/v1/trips")) early.push(pathname);
    });
    await page.route(me, async (route) => {
      holding = true;
      held.resolve();
      await confirm.promise;
      await route.continue();
    });
    await page.getByRole("button", { name: `Sign in as ${fresh.name}` }).click();
    await held.promise;
    await page.waitForURL((address) => address.pathname === new URL(url, page.url()).pathname);
    await page.waitForTimeout(500);
    expect(early).toEqual([]);
    await expect(title(page)).toHaveCount(0);
    expect(await tab(page)).toContain("Rail pass");
    holding = false;
    confirm.resolve();

    await expect(accountButton(page)).toBeVisible();
    await expect.poll(() => tab(page)).toBe("{}");
    await expect(page.getByText("Trip not found")).toBeVisible();
    await expect(title(page)).toHaveCount(0);

    const theirs = new OtherDevice(page);
    const own = await theirs.create(exampleTrip({ title: "Their trip" }));
    await page.goto(addForm(own, "other", "2027-10-05"));
    await expect(title(page)).toHaveValue("");
    await expect(restored(page)).toHaveCount(0);
    await theirs.change(own, { type: "trip.delete" });
    await page.unrouteAll();
    await signOutFromMenu(page);
    await signInAgain(page, everyday);
  });
});

test.describe("a draft is deleted by these and nothing else", () => {
  test("Cancel, Close, a save, an unchanged edit and typing it back", async ({ page, device }) => {
    const { id, bookingId } = await tripWithFlight(device);
    const add = addSlot(id, "other");
    const edit = editSlot(id, bookingId);
    const has = async (slot: string) => expect(Object.keys(await slots(page))).toContain(slot);
    const typeAdd = async () => {
      await page.goto(addForm(id, "other", "2027-10-05"));
      await title(page).fill("Rail pass");
      await has(add);
    };
    const typeEdit = async (code = "TEST42") => {
      await page.goto(editForm(id, bookingId));
      await page.getByLabel("Confirmation code").fill(code);
      await has(edit);
    };

    await typeAdd();
    await button(page, "Cancel").click();
    await expectNoSlot(page, add, "after Cancel");

    await typeAdd();
    const { applied } = await loseNextAnswer(page);
    await save(page).click();
    await applied;
    await button(page, "Close").click();
    await expectNoSlot(page, add, "after Close");

    await typeAdd();
    await save(page).click();
    await expect(heading(page)).not.toHaveText(/^(Edit|Add) /);
    await expect(page.getByRole("status")).toHaveText("Added Rail pass");
    await expectNoSlot(page, add, "after a saved add");

    await typeEdit();
    await save(page).click();
    await expect(heading(page)).not.toHaveText(/^(Edit|Add) /);
    await expect(page.getByRole("status")).toHaveText(`Saved ${FLIGHT}`);
    await expectNoSlot(page, edit, "after a saved edit");

    const writes = trackWrites(page);
    await page.goto(editForm(id, bookingId));
    await title(page).fill(`  ${FLIGHT}  `);
    await has(edit);
    await save(page).click();
    await expect(heading(page)).toHaveText(FLIGHT);
    expect(writes).toEqual([]);
    await expectNoSlot(page, edit, "after an unchanged edit");

    await typeEdit("NEW1");
    await page.getByLabel("Confirmation code").fill("TEST42");
    await expectNoSlot(page, edit, "after typing it back");
    expect(writes).toEqual([]);
  });

  test("another screen keeps it, and Sign out deletes every draft", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const add = addSlot(id, "other");
    // Through the app's own links, so Back and Forward stay in this one page: the form is unmounted
    // and mounted again, with no new document.
    await page.goto(`/trips/${id}/bookings`);
    await page.getByRole("link", { name: "Add booking" }).click();
    await page.getByRole("link", { name: "Other" }).click();
    await expect(heading(page)).toHaveText("Add booking");
    await title(page).fill("Rail pass");
    await page.evaluate(() => Object.defineProperty(window, "samePage", { value: true }));
    await page.goBack();
    await expect(heading(page)).toHaveText("All bookings");
    expect(Object.keys(await slots(page))).toEqual([add]);
    await page.goForward();
    await expect(restored(page)).toBeVisible();
    await expect(title(page)).toHaveValue("Rail pass");
    expect(await page.evaluate(() => "samePage" in window)).toBe(true);

    await signOutFromMenu(page);
    await expect(button(page, "Continue to sign-in")).toBeVisible();
    await expect.poll(() => tab(page)).toBe("{}");
    await signInAgain(page);
  });

  test("a 401 on the first Save keeps the typed values, and one on Try again keeps both", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const add = addSlot(id, "other");
    await page.goto(addForm(id, "other", "2027-10-05"));
    await title(page).fill("Rail pass");
    await expireSignIn(page);
    await save(page).click();
    await signInAgain(page);
    await expect(restored(page)).toBeVisible();
    await expect(title(page)).toHaveValue("Rail pass");
    await expect(title(page)).toBeEnabled();
    expect((await slots(page))[add]).toMatchObject({
      values: { title: "Rail pass" },
      pending: null,
    });

    const { applied } = await loseNextAnswer(page);
    await save(page).click();
    await applied;
    await expect(page.getByText(UNKNOWN)).toBeVisible();
    await expireSignIn(page);
    await button(page, "Try again").click();
    await signInAgain(page);
    await expectLocked(page);
    const kept = (await slots(page))[add];
    expect(kept?.values).toMatchObject({ title: "Rail pass" });
    expect(kept?.pending).not.toBeNull();
  });
});

test.describe("an edit left by an earlier visit", () => {
  test("saved, it ends on the booking's page with one status: Saved", async ({ page, device }) => {
    const { id, bookingId } = await tripWithFlight(device);
    await page.goto(editForm(id, bookingId));
    await page.getByLabel("Confirmation code").fill("TEST42");
    await page.goto(`/trips/${id}/bookings/${bookingId}`);
    await expect(heading(page)).toHaveText(FLIGHT);
    await page.goto(editForm(id, bookingId));
    await expect(restored(page)).toBeVisible();
    await save(page).click();
    await expect(heading(page)).not.toHaveText(/^(Edit|Add) /);
    await expect(page.getByRole("status")).toHaveText(`Saved ${FLIGHT}`);
    await expect(page.getByRole("status")).toHaveCount(1);
    await expect(restored(page)).toHaveCount(0);
    expect(page.url()).toBe(bookingPage(page, id, bookingId));
  });
});

test.describe("storage never breaks the form", () => {
  for (const [name, breakIt] of [
    [
      "blocked",
      () =>
        Object.defineProperty(window, "sessionStorage", {
          get: () => {
            throw new DOMException("denied", "SecurityError");
          },
        }),
    ],
    [
      "full",
      () => {
        Storage.prototype.setItem = () => {
          throw new DOMException("full", "QuotaExceededError");
        };
      },
    ],
    [
      "unreadable",
      () => {
        Storage.prototype.getItem = () => '{"version":1,"userId":';
      },
    ],
  ] as const) {
    test(`${name}: the add form opens, takes input and saves one booking`, async ({
      page,
      device,
    }) => {
      const id = await device.create(exampleTrip());
      const errors: Error[] = [];
      page.on("pageerror", (error) => errors.push(error));
      await page.addInitScript(breakIt);
      await page.goto(addForm(id, "other", "2027-10-05"));
      await title(page).fill("Rail pass");
      await expect(title(page)).toHaveValue("Rail pass");
      await save(page).click();
      await expect(heading(page)).toHaveText("Rail pass");
      await expect(page.getByText("Not saved")).toHaveCount(0);
      expect(errors).toEqual([]);
      expect((await device.bookings(id)).map((booking) => booking.title)).toEqual(["Rail pass"]);
    });
  }
});

test.describe("usable by touch and keyboard, and labelled", () => {
  test("a restored form", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.goto(addForm(id, "flight"));
    await title(page).fill("Manila");
    await page.reload();
    await expect(page.getByRole("status").filter({ hasText: RESTORED })).toBeVisible();
    // Where the form puts focus when it opens without a draft.
    await expect(heading(page)).toBeFocused();
    await expectTouchable(page, "restored form");
    await expectContrast(page, "restored form", "main");

    await tabTo(page, title(page), 10);
    await page.keyboard.press("End");
    await page.keyboard.type(" to Tokyo");
    await expect(title(page)).toHaveValue("Manila to Tokyo");
    await tabTo(page, save(page), 80);
    await page.keyboard.press("Enter");
    const departure = endFields(page, "Departure");
    await expect(departure.getByLabel("Date")).toBeFocused();
    await expect(departure.getByLabel("Date")).toHaveAccessibleDescription("Choose the date");
  });

  test("a restored locked form", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.goto(addForm(id, "other", "2027-10-05"));
    await title(page).fill("Rail pass");
    const { applied } = await loseNextAnswer(page);
    await save(page).click();
    await applied;
    await page.reload();
    await expectLocked(page);
    await expect(page.getByRole("status").filter({ hasText: RESTORED })).toBeVisible();
    await expectTouchable(page, "restored locked form");
    await expectContrast(page, "restored locked form", "main");

    // From the top, the keyboard reaches the two answers and skips every locked field.
    await expect(heading(page)).toBeFocused();
    const reached: string[] = [];
    for (let presses = 0; presses < 30; presses++) {
      await page.keyboard.press("Tab");
      const now = await page.evaluate(() => {
        const active = document.activeElement;
        if (active === null) return "";
        const locked = active.closest("fieldset:disabled") === null ? "" : "LOCKED ";
        return `${locked}${active.tagName} ${active.textContent?.trim() ?? ""}`;
      });
      reached.push(now);
      if (reached.includes("BUTTON Close") && reached.includes("BUTTON Try again")) break;
    }
    expect(reached).toContain("BUTTON Try again");
    expect(reached).toContain("BUTTON Close");
    expect(reached.filter((one) => /^(LOCKED|INPUT|SELECT|TEXTAREA)/.test(one))).toEqual([]);
  });
});
