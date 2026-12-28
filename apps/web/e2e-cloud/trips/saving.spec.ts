import {
  addStop,
  changeIn,
  changesPath,
  exampleTrip,
  expect,
  fillNewStop,
  loseNextAnswer,
  newStop,
  PHONE,
  revealed,
  saveButton,
  stopCard,
  stopCards,
  test,
  trackWrites,
  tripPath,
  tryAgain,
} from "./support.ts";

test.use(PHONE);

test.describe("one tap is applied once", () => {
  test("a double tap on Save sends one request", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "Lunch" });
    const release = Promise.withResolvers<void>();
    await page.route(changesPath(id), async (route) => {
      await release.promise;
      await route.continue();
    });
    const save = await saveButton(page).elementHandle();
    await save?.dblclick();
    await expect(page.getByRole("button", { name: "Saving" })).toBeVisible();
    // Again while it is being saved, by tap and by the keyboard.
    await save?.click({ force: true });
    await save?.press("Enter");
    release.resolve();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(stopCards(page)).toHaveCount(1);
    expect(writes).toHaveLength(1);
    expect((await device.read(id)).stops).toHaveLength(1);
  });

  test("a create whose answer is lost is applied once", async ({ page, device }) => {
    const writes = trackWrites(page);
    await page.goto("/trips/new");
    await page.getByLabel("Title").fill("Autumn test trip");
    await page.getByLabel("City", { exact: true }).fill("Tokyo");
    await page.getByLabel("First day").fill("2027-10-04");
    await page.getByLabel("Last day").fill("2027-10-08");
    const { applied } = await loseNextAnswer(page);
    await page.getByRole("button", { name: "Create trip" }).click();
    expect(await applied).toEqual({ status: 201, replayed: false });

    await expect(page.getByRole("alert")).toContainText("We can't tell if this was saved");
    await expect(page.getByLabel("Title")).toBeDisabled();
    await expect(page.getByLabel("Title")).toHaveValue("Autumn test trip");
    await expect(page.getByRole("combobox")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Close" })).toBeVisible();
    // Applied already, and nothing was sent again by itself.
    const id = writes[0]?.json.id;
    expect((await device.trips()).map((trip) => trip.id)).toEqual([id]);
    expect(writes).toHaveLength(1);

    expect(await tryAgain(page)).toEqual({ status: 201, replayed: "true" });
    await expect(page.getByRole("heading", { level: 1, name: "Autumn test trip" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(`/trips/${id}`);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect((await device.trips()).map((trip) => trip.id)).toEqual([id]);
  });

  test("a stop whose answer is lost is applied once", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "Lunch", time: "12:00" });
    const { applied } = await loseNextAnswer(page);
    await saveButton(page).click();
    expect(await applied).toEqual({ status: 200, replayed: false });

    await expect(page.getByRole("alert")).toContainText("We can't tell if this was saved");
    for (const label of ["Title", "Kind", "Time (optional)", "Minutes", "Note (optional)"]) {
      await expect(page.getByLabel(label), label).toBeDisabled();
    }
    await expect(page.getByLabel("Title")).toHaveValue("Lunch");
    const stopId = changeIn(writes[0]).id;
    expect((await device.read(id)).stops.map((stop) => stop.id)).toEqual([stopId]);

    expect(await tryAgain(page)).toEqual({ status: 200, replayed: "true" });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(stopCards(page)).toHaveCount(1);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect((await device.read(id)).stops.map((stop) => stop.id)).toEqual([stopId]);
  });

  test("Close after an unknown result reads the plan and doesn't say it failed", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "Lunch" });
    const { applied } = await loseNextAnswer(page);
    await saveButton(page).click();
    await applied;
    await page.getByRole("button", { name: "Close" }).click();
    await expect(stopCard(page, "Lunch")).toBeVisible();
    await expect(page.getByRole("status")).toHaveText("This is the latest plan");
    await expect(page.getByText(/not saved/i)).toHaveCount(0);
    expect(writes).toHaveLength(1);
  });

  test("Try again goes away by itself after 23 hours, leaving Close", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.clock.install();
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "Lunch" });
    const { applied } = await loseNextAnswer(page);
    await saveButton(page).click();
    await applied;
    const again = page.getByRole("button", { name: "Try again" });
    await page.clock.fastForward("22:50:00");
    await expect(again).toBeVisible();
    await page.clock.fastForward("11:00");
    await expect(again).toHaveCount(0);
    await expect(page.getByRole("alert")).toContainText(
      "It was too long ago to send again safely.",
    );
    await expect(page.getByRole("button", { name: "Close" })).toBeFocused();
    expect(writes).toHaveLength(1);
  });

  test("nothing in a locked dialog can change a value, and it looks locked", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const lunch = newStop("Lunch", { fixedStartLocal: "12:00", note: "Soba" });
    await device.change(id, lunch);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await page.getByRole("button", { name: "Edit Lunch" }).click();
    await page.getByLabel("Note (optional)").fill("Udon");
    const dialog = page.getByRole("dialog");
    await revealed(dialog);
    const read = () =>
      dialog
        .locator("input, select, textarea")
        .evaluateAll((fields) => fields.map((field) => (field as HTMLInputElement).value));
    const typed = await read();
    const quiet = ["Clear the time", "Remove stop"].map((name) =>
      dialog.getByRole("button", { name }),
    );
    const colours = () =>
      Promise.all(quiet.map((button) => button.evaluate((el) => getComputedStyle(el).color)));
    const active = await colours();

    const { applied } = await loseNextAnswer(page);
    await saveButton(page).click();
    await applied;
    await expect(page.getByRole("alert")).toContainText("We can't tell if this was saved");
    const controls = dialog.locator("fieldset").locator("input, select, textarea, button");
    expect(await controls.count()).toBe(7);
    for (const control of await controls.all()) {
      await expect(control).toBeDisabled();
      await control.scrollIntoViewIfNeeded();
      await control.tap({ force: true });
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Enter");
    }
    expect(await read()).toEqual(typed);
    await expect(page.getByRole("dialog", { name: "Edit stop" })).toBeVisible();
    const locked = await colours();
    for (const [index, colour] of locked.entries()) expect(colour).not.toBe(active[index]);
    for (const button of quiet) await expect(button).toHaveAttribute("data-disabled", "true");
  });

  test("offline sends nothing and keeps the form, and Save works once back online", async ({
    page,
    context,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "Lunch" });
    await context.setOffline(true);
    await saveButton(page).click();
    await expect(page.getByRole("alert")).toContainText("You're offline, so nothing was sent.");
    await expect(page.getByLabel("Title")).toBeEnabled();
    await page.getByLabel("Title").fill("Late lunch");
    await context.setOffline(false);
    // Back online, nothing goes out until Save is tapped.
    await page.waitForTimeout(500);
    expect(writes).toEqual([]);
    await saveButton(page).click();
    await expect(stopCard(page, "Late lunch")).toBeVisible();
    expect(writes).toHaveLength(1);
  });

  test("saved, but the plan can't be read again: Refresh only reads", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "Lunch" });
    let failed = 0;
    await page.route(tripPath(id), (route) => {
      failed++;
      return route.abort();
    });
    await saveButton(page).click();
    // The read after the save is a load: it is tried twice more, after 1 and 3 seconds.
    await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByRole("alert")).toContainText(
      "Saved. The latest plan could not be loaded.",
      { timeout: 10_000 },
    );
    expect(failed).toBe(3);
    await expect(stopCards(page)).toHaveCount(0);
    expect((await device.read(id)).stops).toHaveLength(1);

    const methods: string[] = [];
    page.on("request", (request) => methods.push(request.method()));
    const refresh = page.getByRole("button", { name: "Refresh" });
    await refresh.click();
    await expect.poll(() => failed, { timeout: 10_000 }).toBe(6);
    await expect(page.getByRole("alert")).toContainText("Saved.");
    await page.unrouteAll();
    await refresh.click();
    await expect(stopCard(page, "Lunch")).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(methods).toEqual(["GET", "GET", "GET", "GET"]);
    expect((await device.read(id)).stops).toHaveLength(1);
  });

  test("created, but the plan can't be read: the new trip's screen says so", async ({
    page,
    device,
  }) => {
    await page.goto("/trips/new");
    await page.getByLabel("Title").fill("Autumn test trip");
    await page.getByLabel("City", { exact: true }).fill("Tokyo");
    await page.getByLabel("First day").fill("2027-10-04");
    await page.getByLabel("Last day").fill("2027-10-08");
    // The first read and its two automatic tries fail: a fourth read, if the app started one,
    // would load the plan.
    let reads = 0;
    await page.route(/\/v1\/trips\/[^/]+$/, (route) =>
      ++reads <= 3 ? route.abort() : route.continue(),
    );
    const writes = trackWrites(page);
    await page.getByRole("button", { name: "Create trip" }).click();
    await expect(page.getByRole("alert")).toContainText(
      "Saved. The latest plan could not be loaded.",
      { timeout: 10_000 },
    );
    const [trip] = await device.trips();
    expect(new URL(page.url()).pathname).toBe(`/trips/${trip?.id}`);
    await page.waitForTimeout(500);
    expect(reads).toBe(3);
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Autumn test trip" })).toBeVisible();
    expect(reads).toBe(4);
    expect(writes).toHaveLength(1);
    await addStop(page, { title: "Lunch" });
    await expect(stopCards(page)).toHaveCount(1);
  });
});
