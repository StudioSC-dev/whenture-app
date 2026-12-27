import {
  addStop,
  changeIn,
  day,
  exampleTrip,
  expect,
  fillNewStop,
  newStop,
  PHONE,
  rewriteTrip,
  saveButton,
  stopCard,
  stopCards,
  stopTitles,
  test,
  trackWrites,
} from "./support.ts";

test.use(PHONE);

test.describe("add, edit and remove stops", () => {
  test("a timed stop goes where its time belongs, and changing a time moves nothing", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await addStop(page, { title: "Dinner", kind: "food", time: "19:30" });
    await expect(stopCard(page, "Dinner")).toContainText("7:30 PM");
    await addStop(page, { title: "Lunch", kind: "food", time: "12:00", minutes: "45" });
    await expect(stopCards(page)).toHaveCount(2);
    expect(await stopTitles(page)).toEqual(["Lunch", "Dinner"]);
    await expect(stopCard(page, "Lunch")).toContainText("Allow 45 min");
    const stored = (await device.read(id)).stops;
    expect(stored.map(({ title, tz, date }) => ({ title, tz, date }))).toEqual([
      { title: "Lunch", tz: "Asia/Tokyo", date: "2027-10-05" },
      { title: "Dinner", tz: "Asia/Tokyo", date: "2027-10-05" },
    ]);
    // The zone came from the server: the app sends none.
    expect(writes).toHaveLength(2);
    for (const write of writes) expect(changeIn(write)).not.toHaveProperty("tz");
    await expect(page.getByText("Out of time order")).toHaveCount(0);

    await page.getByRole("button", { name: "Edit Lunch" }).click();
    await page.getByLabel("Time (optional)").fill("21:00");
    await saveButton(page).click();
    await expect(stopCard(page, "Lunch")).toContainText("9:00 PM");
    await expect(stopCard(page, "Dinner")).toContainText("Out of time order");
    await expect(stopCard(page, "Lunch")).not.toContainText("Out of time order");
    expect(await stopTitles(page)).toEqual(["Lunch", "Dinner"]);

    await page.getByRole("button", { name: "Edit Lunch" }).click();
    await page.getByRole("button", { name: "Clear the time" }).click();
    await saveButton(page).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(stopCard(page, "Lunch")).not.toContainText("PM");
    await expect(page.getByText("Out of time order")).toHaveCount(0);
    const lunch = (await device.read(id)).stops.find(({ title }) => title === "Lunch");
    expect(lunch?.fixedStartLocal).toBeNull();
  });

  test("a kind the app doesn't know reads as plain words and isn't sent back", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const tour = newStop("Sumida river", { kind: "activity" });
    await device.change(id, tour);
    await rewriteTrip(page, id, (plan) => {
      for (const stop of plan.stops) stop.kind = "boat_tour";
    });
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(stopCard(page, "Sumida river")).toContainText("Boat tour");
    await page.getByRole("button", { name: "Edit Sumida river" }).click();
    await expect(page.getByLabel("Kind").locator("option:checked")).toHaveText("Boat tour");
    await page.getByLabel("Note (optional)").fill("Pier 2");
    await saveButton(page).click();
    await expect(stopCard(page, "Sumida river")).toContainText("Pier 2");
    expect(writes).toHaveLength(1);
    expect(changeIn(writes[0])).toEqual({ type: "stop.update", stopId: tour.id, note: "Pier 2" });
    expect((await device.read(id)).stops[0]).toMatchObject({ kind: "activity", note: "Pier 2" });
  });

  test("half a time is refused on the field, and an empty one is fine", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await device.change(id, newStop("Dinner", { fixedStartLocal: "19:30" }));
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await page.getByRole("button", { name: "Edit Dinner" }).click();
    const time = page.getByLabel("Time (optional)");
    // Deletes the minutes only: the field still shows 07:-- PM, but its value is empty.
    await time.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Backspace");
    await expect(time).toHaveValue("");
    expect(await time.evaluate((field) => (field as HTMLInputElement).validity.badInput)).toBe(
      true,
    );
    await saveButton(page).click();
    await expect(time).toHaveAccessibleDescription(/Enter the whole time, or delete all of it/);
    await expect(time).toBeFocused();
    expect(writes).toEqual([]);
    expect((await device.read(id)).stops[0]?.fixedStartLocal).toBe("19:30");

    await time.fill("20:15");
    await expect(time).not.toHaveAccessibleDescription(/whole time/);
    await time.fill("");
    await saveButton(page).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(changeIn(writes[0])).toMatchObject({ fixedStartLocal: null });
    expect((await device.read(id)).stops[0]?.fixedStartLocal).toBeNull();
  });

  test("a title over 200 characters is refused on the field, with no request", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "t".repeat(201) });
    await saveButton(page).click();
    await expect(page.getByLabel("Title")).toHaveAccessibleDescription(
      "Keep the title to 200 characters",
    );
    expect(writes).toEqual([]);
    await page.getByLabel("Title").fill("t".repeat(200));
    await saveButton(page).click();
    await expect(stopCards(page)).toHaveCount(1);
    expect(writes).toHaveLength(1);
  });

  test("removing asks first: keeping keeps it, confirming removes it for good", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await device.change(id, newStop("Dinner"), newStop("Lunch"));
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await page.getByRole("button", { name: "Edit Lunch" }).click();
    await page.getByLabel("Note (optional)").fill("Typed before asking");
    await page.getByRole("button", { name: "Remove stop" }).click();
    const question = page.getByRole("dialog", { name: "Remove Lunch?" });
    await expect(question).toContainText("You can't undo this.");
    await question.getByRole("button", { name: "Keep it" }).click();
    await expect(page.getByLabel("Note (optional)")).toHaveValue("Typed before asking");
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(stopCards(page)).toHaveCount(2);
    expect(writes).toEqual([]);

    await page.getByRole("button", { name: "Edit Lunch" }).click();
    await page.getByRole("button", { name: "Remove stop" }).click();
    await question.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(stopCards(page)).toHaveCount(1);
    await page.reload();
    await expect(day(page)).toContainText("Dinner");
    expect(await stopTitles(page)).toEqual(["Dinner"]);
    expect((await device.read(id)).stops.map(({ title }) => title)).toEqual(["Dinner"]);
  });
});
