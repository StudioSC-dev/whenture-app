import type { Page } from "@playwright/test";
import type { TripChange } from "../../src/api/trips.ts";
import { uuidv7 } from "../../src/routes/trips/ids.ts";
import {
  changesPath,
  exampleTrip,
  expect,
  isTripWrite,
  newBooking,
  newStop,
  type OtherDevice,
  PHONE,
  revealed,
  rewriteTrip,
  stopTitles,
  test,
  trackWrites,
  tripPath,
  type Write,
  whileItRereads,
} from "./support.ts";

test.use(PHONE);

const form = (page: Page) => page.getByRole("main");
const save = (page: Page) => form(page).getByRole("button", { name: "Save", exact: true });
const city = (page: Page, number: number) => page.getByRole("group", { name: `City ${number}` });
const question = (page: Page) => page.getByRole("dialog");
const asked = (page: Page) =>
  question(page).getByRole("list", { name: "Stops that move" }).getByRole("listitem");
const changesOf = (write: Write | undefined) => (write?.json.changes ?? []) as TripChange[];

async function openEdit(page: Page, id: string): Promise<void> {
  await page.goto(`/trips/${id}`);
  await page.getByRole("link", { name: "Edit trip" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Edit trip" })).toBeFocused();
}

/** Corrects the first city's zone to Seoul's. */
async function pickSeoul(page: Page): Promise<void> {
  const zone = city(page, 1).getByRole("combobox", { name: "Time zone" });
  await zone.focus();
  await zone.press("ControlOrMeta+a");
  await zone.pressSequentially("seoul");
  await revealed(page.getByRole("listbox"));
  await page.getByRole("option", { name: "Asia/Seoul" }).click();
  await expect(zone).toHaveValue("Asia/Seoul");
}

/** Back on the trip's own screen, with the save confirmed. */
async function expectSaved(page: Page, id: string): Promise<void> {
  await expect(page.getByRole("status")).toHaveText("Trip saved");
  expect(new URL(page.url()).pathname).toBe(`/trips/${id}`);
}

test.describe("edit cities and dates", () => {
  test("a rename sends only the title, and keeps the day that was on screen", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-06`);
    await page.getByRole("link", { name: "Edit trip" }).click();
    await page.getByLabel("Title").fill("Maple leaves");
    await save(page).click();
    await expectSaved(page, id);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Maple leaves");
    await expect(page.getByRole("heading", { level: 2 })).toHaveText("Day 3 · Wed, Oct 6");
    expect(writes).toHaveLength(1);
    expect(changesOf(writes[0])).toEqual([{ type: "trip.update", title: "Maple leaves" }]);
    expect((await device.read(id)).trip.title).toBe("Maple leaves");
    // The form isn't left behind in the history.
    await page.goBack();
    await expect(page.getByRole("heading", { level: 1 })).not.toHaveText("Edit trip");
  });

  test("the whole trip moves to other dates in one request", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await openEdit(page, id);
    await city(page, 1).getByLabel("First day").fill("2027-10-15");
    await city(page, 1).getByLabel("Last day").fill("2027-10-19");
    await city(page, 2).getByLabel("First day").fill("2027-10-19");
    await city(page, 2).getByLabel("Last day").fill("2027-10-23");
    await expect(page.getByTestId("trip-dates")).toHaveText("Oct 15 to 23, 8 nights");
    await save(page).click();
    await expectSaved(page, id);
    await expect(page.getByText("Oct 15 to 23, 2027 · 8 nights")).toBeVisible();
    expect(writes).toHaveLength(1);
    const { trip, cities } = await device.read(id);
    expect([trip.startDate, trip.endDate]).toEqual(["2027-10-15", "2027-10-23"]);
    expect(cities.map(({ startDate, endDate }) => [startDate, endDate])).toEqual([
      ["2027-10-15", "2027-10-19"],
      ["2027-10-19", "2027-10-23"],
    ]);
  });

  test("a city with earlier dates is added, then the last city is removed", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await openEdit(page, id);
    await page.getByRole("button", { name: "Add city" }).click();
    await expect(page.getByLabel("City 3", { exact: true })).toBeFocused();
    await page.getByLabel("City 3", { exact: true }).fill("Seoul");
    await city(page, 3).getByLabel("First day").fill("2027-10-01");
    await city(page, 3).getByLabel("Last day").fill("2027-10-04");
    await save(page).click();
    await expectSaved(page, id);
    const longer = await device.read(id);
    expect(longer.trip).toMatchObject({ startDate: "2027-10-01", endDate: "2027-10-12" });
    expect(longer.cities.map(({ name, tz }) => [name, tz])).toEqual([
      ["Tokyo", "Asia/Tokyo"],
      ["Bangkok", "Asia/Bangkok"],
      ["Seoul", "Asia/Seoul"],
    ]);
    expect(writes).toHaveLength(1);

    await page.getByRole("link", { name: "Edit trip" }).click();
    await page.getByRole("button", { name: "Remove city 2" }).click();
    await save(page).click();
    await expectSaved(page, id);
    const shorter = await device.read(id);
    expect(shorter.trip).toMatchObject({ startDate: "2027-10-01", endDate: "2027-10-08" });
    expect(shorter.cities.map(({ name }) => name)).toEqual(["Tokyo", "Seoul"]);
    expect(writes).toHaveLength(2);

    // One city always stays.
    await page.getByRole("link", { name: "Edit trip" }).click();
    await page.getByRole("button", { name: "Remove city 1" }).click();
    await expect(page.getByRole("button", { name: /^Remove city/ })).toHaveCount(0);
  });

  test("a renamed city keeps its zone, one this browser doesn't list included", async ({
    page,
    device,
  }) => {
    const unlisted = "Asia/Kolkata";
    const trip = exampleTrip();
    const [tokyo, second] = trip.cities ?? [];
    if (!tokyo || !second) throw new Error("the example trip has two cities");
    const id = await device.create({
      ...trip,
      cities: [tokyo, { ...second, name: "Kolkata", tz: unlisted }],
    });
    const writes = trackWrites(page);
    await openEdit(page, id);
    const listed = await page.evaluate(() => Intl.supportedValuesOf("timeZone"));
    expect(listed).not.toContain(unlisted);

    await page.getByLabel("City 1", { exact: true }).fill("Bangkok");
    await page.getByLabel("City 2", { exact: true }).fill("Tokyo");
    const zone = city(page, 2).getByRole("combobox", { name: "Time zone" });
    await expect(zone).toHaveValue(unlisted);
    // Emptied and left, it goes back to the saved zone, not to one named after the city.
    await zone.focus();
    await zone.press("ControlOrMeta+a");
    await zone.press("Backspace");
    await expect(zone).toHaveValue("");
    await zone.press("Tab");
    await expect(zone).toHaveValue(unlisted);
    await save(page).click();
    await expectSaved(page, id);
    expect(writes).toHaveLength(1);
    expect(changesOf(writes[0])).toEqual([
      { type: "city.update", cityId: tokyo.id, name: "Bangkok" },
      { type: "city.update", cityId: second.id, name: "Tokyo" },
    ]);
    expect((await device.read(id)).cities.map(({ name, tz }) => [name, tz])).toEqual([
      ["Bangkok", "Asia/Tokyo"],
      ["Tokyo", unlisted],
    ]);
  });

  test("a corrected zone sends no dates, and takes the city's stops with it", async ({
    page,
    device,
  }) => {
    const trip = exampleTrip();
    const id = await device.create(trip);
    const lunch = newStop("Lunch", { fixedStartLocal: "12:00" });
    const place = newStop("Maisen", { place: { source: "custom", name: "Maisen" } });
    await device.change(id, lunch, place);
    const writes = trackWrites(page);
    await openEdit(page, id);
    await pickSeoul(page);
    await save(page).click();
    await expectSaved(page, id);
    expect(writes).toHaveLength(1);
    expect(changesOf(writes[0])).toEqual([
      { type: "city.update", cityId: trip.cities?.[0]?.id, tz: "Asia/Seoul" },
      { type: "stop.update", stopId: lunch.id, tz: "Asia/Seoul" },
    ]);
    const { stops } = await device.read(id);
    expect(
      Object.fromEntries(
        stops.map(({ title, tz, fixedStartLocal }) => [title, [tz, fixedStartLocal]]),
      ),
    ).toEqual({ Lunch: ["Asia/Seoul", "12:00"], Maisen: ["Asia/Tokyo", null] });
  });

  test("a trip with no dates and no cities can be renamed, then given a city", async ({
    page,
    device,
  }) => {
    const id = await device.create({ id: uuidv7(), title: "Somewhere warm" });
    const writes = trackWrites(page);
    await openEdit(page, id);
    await page.getByLabel("Title").fill("Cebu");
    await save(page).click();
    await expectSaved(page, id);
    expect(changesOf(writes[0])).toEqual([{ type: "trip.update", title: "Cebu" }]);

    await page.getByRole("link", { name: "Edit trip" }).click();
    await page.getByRole("button", { name: "Add city" }).click();
    await page.getByLabel("City", { exact: true }).fill("Manila");
    await page.getByLabel("First day").fill("2027-12-20");
    await page.getByLabel("Last day").fill("2027-12-27");
    await save(page).click();
    await expectSaved(page, id);
    expect((await device.read(id)).trip).toMatchObject({
      startDate: "2027-12-20",
      endDate: "2027-12-27",
    });
  });

  test("too many days is refused with a message and no request", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await openEdit(page, id);
    const dates = page.getByTestId("trip-dates");
    const last = city(page, 2).getByLabel("Last day");
    // The new dates alone, then old and new together.
    await last.fill("2028-04-01");
    await save(page).click();
    await expect(dates).toContainText("A trip can have up to 180 days. This one has 181.");
    await expect(last).toBeFocused();
    await expect(last).toHaveAccessibleDescription(/181/);

    await city(page, 1).getByLabel("First day").fill("2028-03-01");
    await city(page, 1).getByLabel("Last day").fill("2028-03-05");
    await city(page, 2).getByLabel("First day").fill("2028-03-05");
    await save(page).click();
    await expect(dates).toContainText("The old and new dates together cover 181 days.");
    await expect(last).toBeFocused();
    expect(writes).toEqual([]);
  });

  test("more than 100 changes is refused with a message and no request", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const stops = Array.from({ length: 100 }, (_, index) => newStop(`Stop ${index}`));
    await device.change(id, ...stops);
    const writes = trackWrites(page);
    await openEdit(page, id);
    await pickSeoul(page);
    await save(page).click();
    const message = page.getByText("This needs 101 changes, and one save can hold 100.");
    await expect(message).toBeFocused();
    expect(writes).toEqual([]);
  });

  test("Cancel and an unchanged Save send nothing and go back to the trip", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await openEdit(page, id);
    await page.getByLabel("Title").fill("Not this");
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Autumn test trip");
    // Opened by its address, there is no trip screen to go back to.
    await page.goto(`/trips/${id}/edit`);
    await expect(page.getByLabel("Title")).toHaveValue("Autumn test trip");
    await save(page).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Autumn test trip");
    expect(writes).toEqual([]);
  });

  test("what another device changed meanwhile survives the save", async ({ page, device }) => {
    const trip = exampleTrip();
    const id = await device.create(trip);
    await openEdit(page, id);
    await page.getByLabel("City 2", { exact: true }).fill("Phuket");
    await device.change(
      id,
      { type: "trip.update", title: "Theirs" },
      { type: "city.remove", cityId: trip.cities?.[0]?.id ?? "" },
    );
    const writes = trackWrites(page);
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await expect(page.getByLabel("Title")).toHaveValue("Theirs");
    await expect(page.getByLabel("City", { exact: true })).toHaveValue("Phuket");
    await save(page).click();
    await expectSaved(page, id);
    expect(changesOf(writes[0])).toEqual([
      { type: "city.update", cityId: trip.cities?.[1]?.id, name: "Phuket" },
    ]);
    const read = await device.read(id);
    expect([read.trip.title, read.cities.map(({ name }) => name)]).toEqual(["Theirs", ["Phuket"]]);
  });

  test("a lost answer locks the form, and Try again sends the same request", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await openEdit(page, id);
    await page.getByLabel("Title").fill("Once");
    const applied = Promise.withResolvers<number>();
    await page.route(changesPath(id), async (route) => {
      applied.resolve((await route.fetch()).status());
      await route.abort("connectionreset");
    });
    await save(page).click();
    expect(await applied.promise).toBe(200);
    await expect(page.getByRole("alert")).toContainText("We can't tell if this was saved");
    for (const field of await form(page).locator("fieldset input, fieldset button").all()) {
      await expect(field).toBeDisabled();
    }
    await page.unrouteAll();
    const answer = page.waitForResponse((res) => isTripWrite(res.request()));
    await page.getByRole("button", { name: "Try again" }).click();
    expect(await (await answer).headerValue("idempotent-replayed")).toBe("true");
    await expectSaved(page, id);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect((await device.read(id)).trip.version).toBe(2);
  });

  test("saved, but the plan can't be read again: the trip's screen says so", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await openEdit(page, id);
    await page.getByLabel("Title").fill("Maple leaves");
    await page.route(
      (url) => url.pathname === `/v1/trips/${id}`,
      (route) => route.abort(),
    );
    await save(page).click();
    await expect(page.getByRole("alert")).toContainText(
      "Saved. The latest plan could not be loaded.",
    );
    await page.unrouteAll();
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Maple leaves");
  });

  test("only a role that may change the trip can edit it", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    let role = "";
    await rewriteTrip(page, id, (plan) => {
      plan.trip.role = role;
    });
    for (role of ["viewer", "guest"]) {
      await page.goto(`/trips/${id}`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Autumn test trip");
      await expect(page.getByRole("link", { name: "Edit trip" })).toHaveCount(0);
      await page.goto(`/trips/${id}/edit`);
      await expect(page.getByText("Your role on this trip doesn't allow changes.")).toBeVisible();
      await expect(page.getByRole("textbox")).toHaveCount(0);
      await page.getByRole("button", { name: "Back to the trip" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Autumn test trip");
    }
    await page.goto(`/trips/${uuidv7()}/edit`);
    await expect(page.getByRole("heading", { name: "Trip not found" })).toBeVisible();
  });

  test("a saved city's last day moves the next city's first day, and one request carries both", async ({
    page,
    device,
  }) => {
    const trip = exampleTrip();
    const [tokyo, bangkok] = trip.cities ?? [];
    if (tokyo === undefined || bangkok === undefined) throw new Error("two cities");
    const id = await device.create(trip);
    const writes = trackWrites(page);
    await openEdit(page, id);
    await city(page, 1).getByLabel("Last day").fill("2027-10-09");
    await expect(city(page, 2).getByLabel("First day")).toHaveValue("2027-10-09");
    await expect(city(page, 2).getByLabel("Last day")).toHaveValue("2027-10-12");
    await save(page).click();
    await expectSaved(page, id);
    await expect(question(page)).toHaveCount(0);

    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toBe(`/v1/trips/${id}/changes`);
    expect(changesOf(writes[0])).toEqual([
      { type: "city.update", cityId: tokyo.id, endDate: "2027-10-09" },
      { type: "city.update", cityId: bangkok.id, startDate: "2027-10-09" },
    ]);
    const { cities } = await device.read(id);
    expect(cities.map(({ startDate, endDate }) => [startDate, endDate])).toEqual([
      ["2027-10-04", "2027-10-09"],
      ["2027-10-09", "2027-10-12"],
    ]);
  });
});

test.describe("shortening a trip keeps its stops", () => {
  /** One stop with no day yet, one on Oct 11 and a 19:30 dinner on Oct 12. */
  async function tripWithStops(device: OtherDevice) {
    const id = await device.create(exampleTrip());
    const someday = newStop("Someday", { date: null });
    const market = newStop("Market", { date: "2027-10-11" });
    const dinner = newStop("Dinner", { date: "2027-10-12", fixedStartLocal: "19:30" });
    await device.change(id, someday, dinner, market);
    expect((await device.read(id)).stops.find(({ id }) => id === dinner.id)?.tz).toBe(
      "Asia/Bangkok",
    );
    return { id, someday, market, dinner };
  }

  async function endOnOct10(page: Page) {
    await city(page, 2).getByLabel("Last day").fill("2027-10-10");
    await save(page).click();
  }

  test("it names the stops, Go back changes nothing, and Move them keeps times and order", async ({
    page,
    device,
  }) => {
    const { id } = await tripWithStops(device);
    const before = await device.read(id);
    const writes = trackWrites(page);
    await openEdit(page, id);
    await endOnOct10(page);
    await expect(question(page)).toContainText(
      "2 stops are on days you are removing. They will move to No day yet and keep their times.",
    );
    await expect(asked(page)).toHaveText(["MarketMon, Oct 11", "DinnerTue, Oct 12 · 7:30 PM"]);

    await question(page).getByRole("button", { name: "Go back" }).click();
    await expect(question(page)).toHaveCount(0);
    await expect(save(page)).toBeFocused();
    await expect(city(page, 2).getByLabel("Last day")).toHaveValue("2027-10-10");
    expect(writes).toEqual([]);
    expect(await device.read(id)).toEqual(before);

    await save(page).click();
    await question(page).getByRole("button", { name: "Move them and save" }).click();
    await expectSaved(page, id);
    expect(writes).toHaveLength(1);
    const after = await device.read(id);
    expect(after.trip.endDate).toBe("2027-10-10");
    expect(
      after.stops.map(({ title, date, fixedStartLocal, tz }) => [title, date, fixedStartLocal, tz]),
    ).toEqual([
      ["Someday", null, null, "Asia/Tokyo"],
      ["Market", null, null, "Asia/Tokyo"],
      ["Dinner", null, "19:30", "Asia/Tokyo"],
    ]);
    await page.getByRole("link", { name: /^No day yet/ }).click();
    expect(await stopTitles(page)).toEqual(["Someday", "Market", "Dinner"]);
  });

  test("the question follows what another device changed before it opened", async ({
    page,
    device,
  }) => {
    const { id, market, dinner } = await tripWithStops(device);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}`);
    const edit = page.getByRole("link", { name: "Edit trip" });
    await expect(edit).toBeVisible();
    await whileItRereads(page, id, () => edit.click());
    await device.change(
      id,
      { type: "stop.move", stopId: dinner.id, date: "2027-10-09", afterStopId: null },
      newBooking("Example booking", { stopIds: [market.id] }),
    );
    await endOnOct10(page);
    await expect(asked(page)).toHaveText(["MarketMon, Oct 11"]);
    await question(page).getByRole("button", { name: "Move it and save" }).click();
    await expectSaved(page, id);
    expect(writes).toHaveLength(1);
    // Dinner keeps its new day, and the booked market keeps its zone.
    expect((await device.read(id)).stops.map(({ title, date, tz }) => [title, date, tz])).toEqual([
      ["Dinner", "2027-10-09", "Asia/Bangkok"],
      ["Someday", null, "Asia/Tokyo"],
      ["Market", null, "Asia/Bangkok"],
    ]);
  });

  test("the question doesn't wait for that read, and a failed one shows nothing", async ({
    page,
    device,
  }) => {
    const { id } = await tripWithStops(device);
    await page.goto(`/trips/${id}`);
    const edit = page.getByRole("link", { name: "Edit trip" });
    await expect(edit).toBeVisible();
    await whileItRereads(page, id, () => edit.click());
    const held = Promise.withResolvers<void>();
    await page.route(tripPath(id), async (route) => {
      await held.promise;
      await route.abort();
    });
    const failed = page.waitForEvent("requestfailed", (request) =>
      tripPath(id)(new URL(request.url())),
    );
    await endOnOct10(page);
    await expect(asked(page)).toHaveCount(2);
    held.resolve();
    await failed;
    await page.unrouteAll();
    await expect(asked(page)).toHaveCount(2);
    await expect(question(page).getByRole("alert")).toBeEmpty();
    await question(page).getByRole("button", { name: "Move them and save" }).click();
    await expectSaved(page, id);
  });

  test("with no stops on those days, nothing is asked", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await device.change(id, newStop("Lunch"), newStop("Someday", { date: null }));
    const writes = trackWrites(page);
    await openEdit(page, id);
    await endOnOct10(page);
    await expectSaved(page, id);
    expect(writes).toHaveLength(1);
    expect(changesOf(writes[0]).map(({ type }) => type)).toEqual(["city.update", "trip.update"]);
  });

  test("a stop added elsewhere after the question: refused whole, then asked again with three", async ({
    page,
    device,
  }) => {
    const { id, market } = await tripWithStops(device);
    const writes = trackWrites(page);
    await openEdit(page, id);
    await page.getByLabel("Title").fill("Shorter");
    await whileItRereads(page, id, () => endOnOct10(page));
    await expect(asked(page)).toHaveCount(2);
    await device.change(
      id,
      newStop("Massage", { date: "2027-10-11", afterStopId: market.id, kind: "wellness" }),
    );
    const before = await device.read(id);

    const answer = page.waitForResponse((res) => isTripWrite(res.request()));
    await question(page).getByRole("button", { name: "Move them and save" }).click();
    expect((await answer).status()).toBe(409);
    await expect(question(page)).toContainText("3 stops are on days you are removing.");
    await expect(question(page).getByRole("alert")).toContainText("Not saved.");
    await expect(asked(page).getByText(/^(Market|Massage|Dinner)$/)).toHaveText([
      "Market",
      "Massage",
      "Dinner",
    ]);
    // No part of it was applied, and nothing was sent again by itself.
    expect(await device.read(id)).toEqual(before);
    expect(writes).toHaveLength(1);

    await question(page).getByRole("button", { name: "Move them and save" }).click();
    await expectSaved(page, id);
    expect(writes).toHaveLength(2);
    expect(writes[1]?.key).not.toBe(writes[0]?.key);
    const after = await device.read(id);
    expect(after.trip).toMatchObject({ title: "Shorter", endDate: "2027-10-10" });
    expect(after.stops.map(({ title, date }) => [title, date])).toEqual([
      ["Someday", null],
      ["Market", null],
      ["Massage", null],
      ["Dinner", null],
    ]);
  });

  test("a save that asked nothing is refused for a new stop, and then asks", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await openEdit(page, id);
    await city(page, 2).getByLabel("Last day").fill("2027-10-10");
    await device.change(id, newStop("Massage", { date: "2027-10-11" }));
    await save(page).click();
    await expect(question(page)).toContainText("1 stop is on a day you are removing.");
    await question(page).getByRole("button", { name: "Move it and save" }).click();
    await expectSaved(page, id);
    expect((await device.read(id)).stops).toMatchObject([{ title: "Massage", date: null }]);
  });
});
