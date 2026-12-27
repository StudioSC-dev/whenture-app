import type { Page } from "@playwright/test";
import type { TripChange } from "../../src/api/trips.ts";
import {
  changesPath,
  day,
  exampleTrip,
  expect,
  isTripWrite,
  newBooking,
  newStop,
  type OtherDevice,
  PHONE,
  stopCard,
  stopTitles,
  test,
  trackWrites,
  tripPath,
  type Write,
  whileItRereads,
} from "./support.ts";

test.use(PHONE);

const dialog = (page: Page) => page.getByRole("dialog");
const dayField = (page: Page) => dialog(page).getByLabel("Day");
const positionField = (page: Page) => dialog(page).getByLabel("Position");
const moveButton = (page: Page, title: string) =>
  page.getByRole("button", { name: `Move ${title}`, exact: true });
const confirm = (page: Page) => dialog(page).getByRole("button", { name: "Move", exact: true });
const chosen = (page: Page) =>
  positionField(page).evaluate((field) => (field as HTMLSelectElement).selectedOptions[0]?.label);
const types = (write: Write | undefined) =>
  ((write?.json.changes ?? []) as TripChange[]).map(({ type }) => type);

/** Opens Move from the card, picks the place and saves it. */
async function move(
  page: Page,
  title: string,
  to: { day?: string; position?: string },
): Promise<void> {
  await moveButton(page, title).click();
  if (to.day !== undefined) await dayField(page).selectOption({ label: to.day });
  if (to.position !== undefined) await positionField(page).selectOption({ label: to.position });
  await confirm(page).click();
  await expect(dialog(page)).toHaveCount(0);
}

const stored = async (device: OtherDevice, id: string, date: string | null) =>
  (await device.read(id)).stops.filter((stop) => stop.date === date).map(({ title }) => title);

test.describe("move a stop", () => {
  /** Breakfast, lunch at 12:00 and dinner at 19:30 on Oct 5; a market on Oct 6. */
  async function trip(device: OtherDevice) {
    const id = await device.create(exampleTrip());
    const breakfast = newStop("Breakfast");
    const lunch = newStop("Lunch", { afterStopId: breakfast.id, fixedStartLocal: "12:00" });
    const dinner = newStop("Dinner", { afterStopId: lunch.id, fixedStartLocal: "19:30" });
    const market = newStop("Market", { date: "2027-10-06", fixedStartLocal: "15:00" });
    await device.change(id, breakfast, lunch, dinner, market);
    return { id, breakfast, lunch, dinner, market };
  }

  test("within a day: the chosen order, one request, and focus on its Move button", async ({
    page,
    device,
  }) => {
    const { id, breakfast, dinner } = await trip(device);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);

    await moveButton(page, "Dinner").click();
    await expect(dialog(page)).toHaveAccessibleName("Move Dinner");
    expect(await chosen(page)).toBe("After Lunch");
    expect(await positionField(page).locator("option").allTextContents()).toEqual([
      "First",
      "After Breakfast",
      "After Lunch",
    ]);
    await positionField(page).selectOption({ label: "First" });
    await confirm(page).click();
    await expect(page.getByRole("status")).toHaveText("Moved Dinner");
    await expect(moveButton(page, "Dinner")).toBeFocused();
    expect(await stopTitles(page)).toEqual(["Dinner", "Breakfast", "Lunch"]);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.json.changes).toEqual([
      { type: "stop.move", stopId: dinner.id, date: "2027-10-05", afterStopId: null },
    ]);

    await move(page, "Dinner", { position: "After Breakfast" });
    await expect(moveButton(page, "Dinner")).toBeFocused();
    expect(writes[1]?.json.changes).toEqual([
      { type: "stop.move", stopId: dinner.id, date: "2027-10-05", afterStopId: breakfast.id },
    ]);
    expect(await stored(device, id, "2027-10-05")).toEqual(["Breakfast", "Dinner", "Lunch"]);
  });

  test("to another day: the day on screen stays, and focus goes to the next stop", async ({
    page,
    device,
  }) => {
    const { id } = await trip(device);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);

    // It starts where a new stop at 12:00 would go: before the 15:00 market.
    await moveButton(page, "Lunch").click();
    await dayField(page).selectOption({ label: "Day 3, Wed, Oct 6" });
    expect(await chosen(page)).toBe("First");
    await dayField(page).selectOption({ label: "Day 4, Thu, Oct 7" });
    await dayField(page).selectOption({ label: "Day 3, Wed, Oct 6" });
    await confirm(page).click();
    await expect(page.getByRole("status")).toHaveText("Moved Lunch to Day 3, Wed, Oct 6");
    await expect(day(page).getByRole("heading", { level: 2 })).toHaveText("Day 2 · Tue, Oct 5");
    await expect(stopCard(page, "Dinner")).toBeFocused();
    expect(await stored(device, id, "2027-10-06")).toEqual(["Lunch", "Market"]);

    // The last one left falls back to the previous stop, and then to Add stop.
    await move(page, "Dinner", { day: "Day 3, Wed, Oct 6" });
    await expect(stopCard(page, "Breakfast")).toBeFocused();
    await move(page, "Breakfast", { day: "Day 3, Wed, Oct 6", position: "After Lunch" });
    await expect(page.getByRole("button", { name: "Add stop" })).toBeFocused();
    expect(await stored(device, id, "2027-10-06")).toEqual([
      "Lunch",
      "Breakfast",
      "Market",
      "Dinner",
    ]);
    expect(writes.map(types)).toEqual([["stop.move"], ["stop.move"], ["stop.move"]]);
  });

  test("to No day yet and back, with Day 1 on screen once none is left there", async ({
    page,
    device,
  }) => {
    const { id } = await trip(device);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await move(page, "Lunch", { day: "No day yet" });
    await expect(page.getByRole("status")).toHaveText("Moved Lunch to No day yet");
    await move(page, "Breakfast", { day: "No day yet" });
    expect(await stored(device, id, null)).toEqual(["Lunch", "Breakfast"]);

    await page.getByRole("link", { name: /^No day yet/ }).click();
    await move(page, "Breakfast", { position: "First" });
    expect(await stored(device, id, null)).toEqual(["Breakfast", "Lunch"]);
    await move(page, "Breakfast", { day: "Day 2, Tue, Oct 5", position: "First" });
    await expect(stopCard(page, "Lunch")).toBeFocused();
    await move(page, "Lunch", { day: "Day 2, Tue, Oct 5", position: "After Breakfast" });
    const heading = day(page).getByRole("heading", { level: 2 });
    await expect(heading).toHaveText("Day 1 · Mon, Oct 4");
    await expect(heading).toBeFocused();
    expect(await stored(device, id, "2027-10-05")).toEqual(["Breakfast", "Lunch", "Dinner"]);
    expect(writes.map(types)).toEqual(Array.from({ length: 5 }, () => ["stop.move"]));
    expect(new URL(page.url()).searchParams.get("day")).toBe("2027-10-04");
  });

  test("from No day yet, when another device took the other one: Day 1's heading has focus", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const onsen = newStop("Onsen", { date: null });
    const sento = newStop("Sento", { date: null });
    await device.change(id, onsen, sento);
    await page.goto(`/trips/${id}?day=unscheduled`);
    await whileItRereads(page, id, () => moveButton(page, "Onsen").click());
    await dayField(page).selectOption({ label: "Day 2, Tue, Oct 5" });
    await device.change(id, { type: "stop.remove", stopId: sento.id });
    await confirm(page).click();
    await expect(dialog(page)).toHaveCount(0);
    const heading = day(page).getByRole("heading", { level: 2 });
    await expect(heading).toHaveText("Day 1 · Mon, Oct 4");
    await expect(heading).toBeFocused();
  });

  test("into another zone the stop's zone goes with it, in the same request", async ({
    page,
    device,
  }) => {
    const { id, dinner } = await trip(device);
    const writes = trackWrites(page);
    const zone = async () =>
      (await device.read(id)).stops.find((stop) => stop.id === dinner.id)?.tz;
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await move(page, "Dinner", { day: "Day 6, Sat, Oct 9" });
    expect(writes[0]?.json.changes).toEqual([
      { type: "stop.move", stopId: dinner.id, date: "2027-10-09", afterStopId: null },
      { type: "stop.update", stopId: dinner.id, tz: "Asia/Bangkok" },
    ]);
    expect(await zone()).toBe("Asia/Bangkok");

    await page.getByRole("link", { name: /^Sat 9/ }).click();
    await move(page, "Dinner", { day: "No day yet" });
    expect(await zone()).toBe("Asia/Tokyo");
    await page.getByRole("link", { name: /^No day yet/ }).click();
    await move(page, "Dinner", { day: "Day 6, Sat, Oct 9" });
    expect(await zone()).toBe("Asia/Bangkok");
    expect(writes).toHaveLength(3);
  });

  test("a stop with a place keeps its zone", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const place = { source: "custom", name: "Maisen" } as const;
    await device.change(id, newStop("Maisen", { place }));
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await move(page, "Maisen", { day: "Day 6, Sat, Oct 9" });
    expect(writes.map(types)).toEqual([["stop.move"]]);
    expect((await device.read(id)).stops[0]).toMatchObject({
      date: "2027-10-09",
      tz: "Asia/Tokyo",
    });
  });

  test("a stop linked to a booking keeps the link, its zone and its time", async ({
    page,
    device,
  }) => {
    const { id, dinner } = await trip(device);
    await device.change(id, newBooking("Example booking", { stopIds: [dinner.id] }));
    const linked = async () => (await device.read(id)).stops.find((stop) => stop.id === dinner.id);
    const bookingId = (await linked())?.bookingId;
    expect(bookingId).toEqual(expect.any(String));
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await move(page, "Dinner", { day: "Day 6, Sat, Oct 9" });
    expect(writes.map(types)).toEqual([["stop.move"]]);
    expect(await linked()).toMatchObject({
      date: "2027-10-09",
      bookingId,
      tz: "Asia/Tokyo",
      fixedStartLocal: "19:30",
    });
    await page.getByRole("link", { name: /^Sat 9/ }).click();
    await expect(stopCard(page, "Dinner")).toContainText("7:30 PM, Tokyo time");
  });

  test("a stop booked on another device before Move opened keeps its zone", async ({
    page,
    device,
  }) => {
    const { id, dinner } = await trip(device);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(moveButton(page, "Dinner")).toBeVisible();
    await device.change(id, newBooking("Example booking", { stopIds: [dinner.id] }), {
      type: "stop.update",
      stopId: dinner.id,
      title: "Booked dinner",
    });
    await moveButton(page, "Dinner").click();
    await expect(dialog(page)).toHaveAccessibleName("Move Booked dinner");
    await dayField(page).selectOption({ label: "Day 6, Sat, Oct 9" });
    await confirm(page).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(writes.map(types)).toEqual([["stop.move"]]);
    expect((await device.read(id)).stops.find((stop) => stop.id === dinner.id)).toMatchObject({
      date: "2027-10-09",
      tz: "Asia/Tokyo",
    });
  });

  test("Move doesn't wait for the read it starts, and a failed one shows nothing", async ({
    page,
    device,
  }) => {
    const { id } = await trip(device);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(moveButton(page, "Lunch")).toBeVisible();
    const held = Promise.withResolvers<void>();
    await page.route(tripPath(id), async (route) => {
      await held.promise;
      await route.abort();
    });
    const failed = page.waitForEvent("requestfailed", (request) =>
      tripPath(id)(new URL(request.url())),
    );
    await moveButton(page, "Lunch").click();
    await positionField(page).selectOption({ label: "First" });
    held.resolve();
    await failed;
    await expect(dialog(page).getByRole("alert")).toBeEmpty();
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    await expect(moveButton(page, "Lunch")).toBeFocused();
    await expect(page.getByText(/could not be loaded/)).toHaveCount(0);
  });

  test("a late answer to that read doesn't bring an older plan back", async ({ page, device }) => {
    const { id, lunch } = await trip(device);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(moveButton(page, "Lunch")).toBeVisible();
    const [read, release, answered] = [0, 0, 0].map(() => Promise.withResolvers<void>());
    let reads = 0;
    await page.route(tripPath(id), async (route) => {
      reads += 1;
      const first = reads === 1;
      const response = await route.fetch();
      if (first) {
        read?.resolve();
        await release?.promise;
      }
      await route.fulfill({ response });
      if (first) answered?.resolve();
    });
    await moveButton(page, "Lunch").click();
    await read?.promise;
    await device.change(id, { type: "stop.update", stopId: lunch.id, title: "Soba" });
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await expect(dialog(page)).toHaveAccessibleName("Move Soba");
    release?.resolve();
    await answered?.promise;
    await page.waitForTimeout(300);
    await expect(dialog(page)).toHaveAccessibleName("Move Soba");
  });

  test("an unchanged move and Cancel send nothing, with focus back on Move", async ({
    page,
    device,
  }) => {
    const { id } = await trip(device);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await move(page, "Lunch", {});
    await expect(moveButton(page, "Lunch")).toBeFocused();
    await moveButton(page, "Lunch").click();
    await dayField(page).selectOption({ label: "No day yet" });
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    await expect(moveButton(page, "Lunch")).toBeFocused();
    await move(page, "Lunch", { position: "First" });
    expect(writes).toHaveLength(1);
  });

  test("by keyboard alone", async ({ page, device }) => {
    const { id } = await trip(device);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(moveButton(page, "Dinner")).toBeVisible();
    const tabTo = async (control: ReturnType<Page["locator"]>) => {
      for (let presses = 0; presses < 40; presses++) {
        if (await control.evaluate((element) => element === document.activeElement)) return;
        await page.keyboard.press("Tab");
      }
      await expect(control).toBeFocused();
    };
    await tabTo(moveButton(page, "Dinner"));
    await page.keyboard.press("Enter");
    await tabTo(dayField(page));
    await page.keyboard.type("Day 3");
    await page.keyboard.press("Tab");
    await expect(positionField(page)).toBeFocused();
    expect(await chosen(page)).toBe("After Market");
    await page.keyboard.type("First");
    await tabTo(confirm(page));
    await page.keyboard.press("Enter");
    await expect(page.getByRole("status")).toHaveText("Moved Dinner to Day 3, Wed, Oct 6");
    await expect(stopCard(page, "Lunch")).toBeFocused();
    expect(await stored(device, id, "2027-10-06")).toEqual(["Dinner", "Market"]);
  });

  test("the stop it goes after is removed elsewhere: refused, shown again, then saved", async ({
    page,
    device,
  }) => {
    const { id, market } = await trip(device);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await whileItRereads(page, id, () => moveButton(page, "Dinner").click());
    await dayField(page).selectOption({ label: "Day 3, Wed, Oct 6" });
    expect(await chosen(page)).toBe("After Market");
    await device.change(id, { type: "stop.remove", stopId: market.id });
    const answer = page.waitForResponse((res) => isTripWrite(res.request()));
    await confirm(page).click();
    expect((await answer).status()).toBe(404);
    await expect(dialog(page).getByRole("alert")).toContainText("Not saved. The plan changed");
    await expect(dayField(page)).toHaveValue("2027-10-06");
    expect(await chosen(page)).toBe("First");
    await confirm(page).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(writes[1]?.key).not.toBe(writes[0]?.key);
    expect(await stored(device, id, "2027-10-06")).toEqual(["Dinner"]);
  });

  test("the stop itself is removed elsewhere: only Close is left", async ({ page, device }) => {
    const { id, lunch } = await trip(device);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await whileItRereads(page, id, () => moveButton(page, "Lunch").click());
    await positionField(page).selectOption({ label: "First" });
    await device.change(id, { type: "stop.remove", stopId: lunch.id });
    await confirm(page).click();
    await expect(dialog(page).getByRole("alert")).toContainText("Lunch was removed from this trip");
    const enabled = dialog(page).locator("button:enabled, select:enabled");
    await expect(enabled).toHaveText(["Close"]);
    await enabled.click();
    await expect(stopCard(page, "Lunch")).toHaveCount(0);
  });

  test("a move nobody can confirm keeps showing the day and position it sent", async ({
    page,
    device,
  }) => {
    const { id, market, dinner } = await trip(device);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await whileItRereads(page, id, () => moveButton(page, "Dinner").click());
    await dayField(page).selectOption({ label: "Day 3, Wed, Oct 6" });
    expect(await chosen(page)).toBe("After Market");
    const applied = Promise.withResolvers<number>();
    await page.route(changesPath(id), async (route) => {
      applied.resolve((await route.fetch()).status());
      await route.abort("connectionreset");
    });
    await confirm(page).click();
    expect(await applied.promise).toBe(200);
    await expect(dialog(page).getByRole("alert")).toContainText("We can't tell if this was saved");
    await page.unrouteAll();

    await device.change(
      id,
      { type: "stop.remove", stopId: market.id },
      { type: "stop.move", stopId: dinner.id, date: "2027-10-07", afterStopId: null },
    );
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    // The screen behind the dialog has the new plan.
    await expect(page.locator('a[href$="day=2027-10-07"]')).toHaveAttribute(
      "aria-label",
      /1 stop$/,
    );
    await expect(dayField(page)).toHaveValue("2027-10-06");
    expect(await chosen(page)).toBe("After Market");
    await dialog(page).getByRole("button", { name: "Try again" }).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(writes[1]).toEqual(writes[0]);
    expect(await stored(device, id, "2027-10-07")).toEqual(["Dinner"]);
  });

  test("a lost answer locks the choice, and Try again sends the same request", async ({
    page,
    device,
  }) => {
    const { id } = await trip(device);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    const { version } = (await device.read(id)).trip;
    const applied = Promise.withResolvers<number>();
    await page.route(changesPath(id), async (route) => {
      applied.resolve((await route.fetch()).status());
      await route.abort("connectionreset");
    });
    await moveButton(page, "Dinner").click();
    await positionField(page).selectOption({ label: "First" });
    await confirm(page).click();
    expect(await applied.promise).toBe(200);
    await expect(dialog(page).getByRole("alert")).toContainText("We can't tell if this was saved");
    await expect(dayField(page)).toBeDisabled();
    await expect(positionField(page)).toBeDisabled();
    await page.unrouteAll();
    const answer = page.waitForResponse((res) => isTripWrite(res.request()));
    await dialog(page).getByRole("button", { name: "Try again" }).click();
    expect(await (await answer).headerValue("idempotent-replayed")).toBe("true");
    await expect(dialog(page)).toHaveCount(0);
    await expect(moveButton(page, "Dinner")).toBeFocused();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect(await stopTitles(page)).toEqual(["Dinner", "Breakfast", "Lunch"]);
    expect((await device.read(id)).trip.version).toBe(version + 1);
  });
});
