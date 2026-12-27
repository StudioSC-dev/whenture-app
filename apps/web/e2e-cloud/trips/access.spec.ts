import {
  changesPath,
  exampleTrip,
  expect,
  expectContrast,
  expectTouchable,
  fillNewStop,
  newStop,
  PHONE,
  revealed,
  saveButton,
  stopCard,
  stopCards,
  tabTo,
  test,
} from "./support.ts";

test.use(PHONE);

test.describe("usable by touch and keyboard, and labelled", () => {
  test("every control is named and big enough, and every colour readable, on every screen", async ({
    page,
    device,
  }) => {
    test.setTimeout(90_000);
    const check = async (screen: string) => {
      await expectTouchable(page, screen);
      await expectContrast(page, screen);
    };
    await check("empty list");
    const id = await device.create(exampleTrip());
    for (const status of ["idea", "booked", "active", "done"] as const) {
      await device.create(exampleTrip({ title: `${status} trip`, status, cities: [] }));
    }
    const museum = newStop("Museum", { fixedStartLocal: "21:00", note: "Closed on Mondays" });
    const late = newStop("Dinner", { afterStopId: museum.id, fixedStartLocal: "19:30" });
    await device.change(id, museum, late, newStop("Onsen", { date: null }));
    await page.reload();
    await expect(page.getByRole("listitem")).toHaveCount(5);
    await check("list");

    await page.goto("/trips/new");
    await page.getByRole("button", { name: "Add city" }).click();
    await page.getByRole("button", { name: "Create trip" }).click();
    await expect(page.getByText("Enter a title")).toBeVisible();
    await check("create, with mistakes");
    await page.getByRole("combobox").first().pressSequentially("america/n");
    const zones = page.getByRole("listbox");
    await revealed(zones);
    await expectTouchable(page, "create, choosing a zone", zones);
    await page.keyboard.press("ArrowDown");
    await expect(zones.locator("[data-focused]")).toHaveCount(1);
    await expectContrast(page, "create, choosing a zone", "[role=listbox]");

    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(page.getByText("Out of time order")).toBeVisible();
    await check("trip");

    await page.getByRole("button", { name: "Edit Dinner" }).click();
    await revealed(page.getByRole("dialog"));
    await check("edit stop");
    await page.getByRole("button", { name: "Remove stop" }).click();
    await revealed(page.getByRole("dialog"));
    await check("remove stop");
    await page.getByRole("button", { name: "Keep it" }).click();
    await page.getByRole("button", { name: "Cancel" }).click();

    await fillNewStop(page, { title: "Lunch", minutes: "x" });
    await saveButton(page).click();
    await revealed(page.getByRole("dialog"));
    await check("add stop, with a mistake");
    await page.getByLabel("Minutes").fill("60");
    await page.route(changesPath(id), (route) => route.fulfill({ status: 409, body: "{}" }));
    await saveButton(page).click();
    await expect(page.getByText(/^Not saved/)).toBeVisible();
    await check("add stop, refused");
    await page.unrouteAll();
    await page.route(changesPath(id), (route) => route.abort());
    await saveButton(page).click();
    await expect(page.getByText("We can't tell if this was saved")).toBeVisible();
    await check("add stop, unknown");
  });

  test("a stop can be added, edited and removed by keyboard alone", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(page.getByText("Nothing planned yet")).toBeVisible();
    const add = page.getByRole("button", { name: "Add stop" });
    const status = page.getByRole("status");

    await tabTo(page, add);
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Title")).toBeFocused();
    await page.keyboard.type("Lunch");
    await page.keyboard.press("Tab");
    await page.keyboard.type("Food");
    await page.keyboard.press("Tab");
    await page.keyboard.type("1200PM");
    await expect(page.getByLabel("Time (optional)")).toHaveValue("12:00");
    await tabTo(page, page.getByLabel("Minutes"));
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(stopCard(page, "Lunch")).toContainText("Food");
    await expect(stopCard(page, "Lunch")).toContainText("12:00 PM");
    await expect(stopCard(page, "Lunch")).toBeFocused();
    await expect(status).toHaveText("Added Lunch");

    const edit = page.getByRole("button", { name: "Edit Lunch" });
    await page.keyboard.press("Tab");
    await expect(edit).toBeFocused();
    await page.keyboard.press("Enter");
    await tabTo(page, page.getByLabel("Note (optional)"));
    await page.keyboard.type("Soba");
    await tabTo(page, saveButton(page));
    await page.keyboard.press("Enter");
    await expect(stopCard(page, "Lunch")).toContainText("Soba");
    await expect(status).toHaveText("Saved Lunch");
    await expect(edit).toBeFocused();

    await page.keyboard.press("Enter");
    await tabTo(page, page.getByRole("button", { name: "Remove stop" }));
    await page.keyboard.press("Enter");
    await tabTo(page, page.getByRole("button", { name: "Remove", exact: true }));
    await page.keyboard.press("Enter");
    await expect(stopCards(page)).toHaveCount(0);
    await expect(status).toHaveText("Removed Lunch");
    await expect(add).toBeFocused();
    expect((await device.read(id)).stops).toEqual([]);
  });

  test("a failed check focuses the first bad field, with its message linked", async ({
    page,
    device,
  }) => {
    await page.goto("/trips/new");
    const create = page.getByRole("button", { name: "Create trip" });
    await create.click();
    await expect(page.getByLabel("Title")).toBeFocused();
    await expect(page.getByLabel("Title")).toHaveAccessibleDescription("Enter a title");
    await page.getByLabel("Title").fill("Autumn");
    await page.getByLabel("City", { exact: true }).fill("Kyoto");
    await create.click();
    const zone = page.getByRole("combobox", { name: "Time zone" });
    await expect(zone).toBeFocused();
    await expect(zone).toHaveAccessibleDescription("Choose a time zone");

    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "Lunch", minutes: "9999" });
    await saveButton(page).click();
    const minutes = page.getByLabel("Minutes");
    await expect(minutes).toBeFocused();
    await expect(minutes).toHaveAttribute("aria-invalid", "true");
    await expect(minutes).toHaveAccessibleDescription(/1440/);
  });

  test("a dialog holds focus, and Cancel gives it back to the button that opened it", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await device.change(id, newStop("Lunch"));
    await page.goto(`/trips/${id}?day=2027-10-05`);
    for (const name of ["Add stop", "Edit Lunch"]) {
      const opener = page.getByRole("button", { name });
      for (const leave of ["Cancel", "Escape"]) {
        await opener.click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toHaveCount(1);
        for (const key of ["Tab", "Shift+Tab"]) {
          for (let presses = 0; presses < 12; presses++) {
            await page.keyboard.press(key);
            expect(
              await dialog.evaluate((element) => element.contains(document.activeElement)),
              `${name}: ${key} ${presses}`,
            ).toBe(true);
          }
        }
        if (leave === "Escape") await page.keyboard.press("Escape");
        else await page.getByRole("button", { name: "Cancel" }).click();
        await expect(dialog).toHaveCount(0);
        await expect(opener, `${name}, ${leave}`).toBeFocused();
      }
    }
  });

  test("after a removal, focus is on the next stop, else the previous one, else Add stop", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const [one, two, three] = [newStop("One"), newStop("Two"), newStop("Three")];
    await device.change(
      id,
      one,
      { ...two, afterStopId: one.id },
      { ...three, afterStopId: two.id },
    );
    await page.goto(`/trips/${id}?day=2027-10-05`);
    const remove = async (title: string) => {
      await page.getByRole("button", { name: `Edit ${title}` }).click();
      await page.getByRole("button", { name: "Remove stop" }).click();
      await page.getByRole("button", { name: "Remove", exact: true }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByRole("status")).toHaveText(`Removed ${title}`);
    };
    await remove("Two");
    await expect(stopCard(page, "Three")).toBeFocused();
    await remove("Three");
    await expect(stopCard(page, "One")).toBeFocused();
    await remove("One");
    await expect(page.getByRole("button", { name: "Add stop" })).toBeFocused();
  });

  test("with no card and no Add stop left, focus is on the trip's title", async ({
    page,
    device,
  }) => {
    const { id } = exampleTrip();
    await device.create({ id, title: "Somewhere warm" });
    await device.change(id, newStop("Call the hotel", { date: null, tz: "Asia/Tokyo" }));
    await page.goto(`/trips/${id}`);
    await page.getByRole("button", { name: "Edit Call the hotel" }).click();
    await page.getByRole("button", { name: "Remove stop" }).click();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(page.getByText("No dates yet")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: "Somewhere warm" })).toBeFocused();
  });

  test("the edit form, its question and the Move dialog pass the same checks", async ({
    page,
    device,
  }) => {
    test.setTimeout(60_000);
    const check = async (screen: string) => {
      await expectTouchable(page, screen);
      await expectContrast(page, screen);
    };
    const id = await device.create(exampleTrip());
    const dinner = newStop("Dinner", { date: "2027-10-12", fixedStartLocal: "19:30" });
    await device.change(id, dinner, newStop("Lunch"), newStop("Market", { date: "2027-10-11" }));

    await page.goto(`/trips/${id}/edit`);
    await expect(page.getByLabel("Title")).toHaveValue("Autumn test trip");
    await check("edit trip");
    const save = page.getByRole("button", { name: "Save", exact: true });
    await page.getByLabel("Title").fill("");
    await page.getByLabel("City 2", { exact: true }).fill("");
    await save.click();
    const title = page.getByLabel("Title");
    await expect(title).toBeFocused();
    await expect(title).toHaveAccessibleDescription("Enter a title");
    await check("edit trip, with mistakes");
    await title.fill("Autumn");
    await page.getByLabel("City 2", { exact: true }).fill("Bangkok");
    await page.getByLabel("Last day").nth(1).fill("2027-10-10");
    await save.click();
    const dialog = page.getByRole("dialog");
    await revealed(dialog);
    await expect(dialog).toHaveAccessibleName("Move 2 stops?");
    await expect(dialog.getByRole("heading")).toBeFocused();
    await check("question");
    await page.keyboard.press("Escape");
    await expect(save).toBeFocused();

    await page.goto(`/trips/${id}?day=2027-10-05`);
    const move = page.getByRole("button", { name: "Move Lunch" });
    for (const leave of ["Cancel", "Escape"]) {
      await move.click();
      await revealed(dialog);
      if (leave === "Cancel") await check("move");
      for (const key of ["Tab", "Shift+Tab"]) {
        for (let presses = 0; presses < 8; presses++) {
          await page.keyboard.press(key);
          expect(
            await dialog.evaluate((element) => element.contains(document.activeElement)),
            `${key} ${presses}`,
          ).toBe(true);
        }
      }
      if (leave === "Escape") await page.keyboard.press("Escape");
      else await page.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(move, leave).toBeFocused();
    }
  });

  test("a trip can be edited by keyboard alone", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await device.change(id, newStop("Market", { date: "2027-10-11" }));
    await page.goto(`/trips/${id}`);
    const edit = page.getByRole("link", { name: "Edit trip" });
    await expect(edit).toBeVisible();
    await tabTo(page, edit);
    await page.keyboard.press("Enter");
    await tabTo(page, page.getByLabel("Last day").nth(1));
    await page.keyboard.type("10102027");
    await expect(page.getByLabel("Last day").nth(1)).toHaveValue("2027-10-10");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog").getByRole("heading")).toBeFocused();
    await tabTo(page, page.getByRole("button", { name: "Move it and save" }));
    await page.keyboard.press("Enter");
    await expect(page.getByRole("status")).toHaveText("Trip saved");
    expect((await device.read(id)).trip.endDate).toBe("2027-10-10");
  });
});
