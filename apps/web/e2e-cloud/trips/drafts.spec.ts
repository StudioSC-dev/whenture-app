import type { Page } from "@playwright/test";
import {
  accountButton,
  signOut as signOutFromMenu,
  startSignIn,
  type Traveler,
} from "../helpers.ts";
import {
  changeIn,
  changesPath,
  day,
  exampleTrip,
  expect,
  expectContrast,
  expectTouchable,
  fillNewStop,
  isTripWrite,
  loseNextAnswer,
  newStop,
  type OtherDevice,
  PHONE,
  saveButton,
  stopCard,
  stopCards,
  stopTitles,
  tabTo,
  test,
  trackWrites,
  tripTravelers,
  tryAgain,
  whileItRereads,
} from "./support.ts";

test.use(PHONE);

const RESTORED = "Restored what you typed";
const UNKNOWN = "We can't tell if this was saved";

const dialog = (page: Page) => page.getByRole("dialog");
const title = (page: Page) => page.getByLabel("Title");
const restored = (page: Page) => page.getByText(RESTORED);
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const unfinished = (page: Page) => page.getByRole("region", { name: "Not finished" });

/** Everything this tab keeps, and everything the browser keeps. */
const kept = (page: Page) =>
  page.evaluate(() => ({
    tab: JSON.stringify({ ...window.sessionStorage }),
    browser: JSON.stringify({ ...window.localStorage }),
    url: window.location.href,
  }));
async function expectNoDraft(page: Page, message?: string): Promise<void> {
  await expect.poll(async () => (await kept(page)).tab, message).toBe("{}");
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

/** The example trip with Breakfast and Lunch on Oct 5. */
async function tripWithStops(device: OtherDevice) {
  const id = await device.create(exampleTrip());
  const breakfast = newStop("Breakfast");
  const lunch = newStop("Lunch", { afterStopId: breakfast.id, fixedStartLocal: "12:00" });
  await device.change(id, breakfast, lunch);
  return { id, breakfast, lunch, url: `/trips/${id}?day=2027-10-05` };
}

interface Form {
  name: string;
  /** Opens the form and types in it, starting from the trip's screen. */
  type: (page: Page) => Promise<void>;
  /** What was typed is in the open form. */
  check: (page: Page) => Promise<void>;
  /** What the trip's screen says about it, for the forms that aren't in the URL. */
  notice: string | null;
  /** Text that is only in this form's draft. */
  secret: string;
  submit: string;
}

const FORMS: Form[] = [
  {
    name: "New trip",
    type: async (page) => {
      await page.goto("/trips/new");
      await title(page).fill("Hanami again");
      await page.getByLabel("City", { exact: true }).fill("Tokyo");
      await page.getByLabel("First day").fill("2028-03-28");
      await page.getByLabel("Last day").fill("2028-04-02");
    },
    check: async (page) => {
      await expect(title(page)).toHaveValue("Hanami again");
      await expect(page.getByLabel("City", { exact: true })).toHaveValue("Tokyo");
      await expect(page.getByRole("combobox")).toHaveValue("Asia/Tokyo");
      await expect(page.getByLabel("First day")).toHaveValue("2028-03-28");
      await expect(page.getByLabel("Last day")).toHaveValue("2028-04-02");
    },
    notice: null,
    secret: "Hanami again",
    submit: "Create trip",
  },
  {
    name: "Edit trip",
    type: async (page) => {
      await page.getByRole("link", { name: "Edit trip" }).click();
      await title(page).fill("Autumn with Mum");
    },
    check: async (page) => {
      await expect(title(page)).toHaveValue("Autumn with Mum");
      await expect(page.getByRole("textbox", { name: "City 2" })).toHaveValue("Bangkok");
    },
    notice: null,
    secret: "Autumn with Mum",
    submit: "Save",
  },
  {
    name: "Add stop",
    type: (page) =>
      fillNewStop(page, {
        title: "Ramen",
        kind: "food",
        time: "18:30",
        minutes: "45",
        note: "Cash only",
      }),
    check: async (page) => {
      await expect(dialog(page)).toHaveAccessibleName("Add stop");
      await expect(title(page)).toHaveValue("Ramen");
      await expect(page.getByLabel("Kind")).toHaveValue("food");
      await expect(page.getByLabel("Time (optional)")).toHaveValue("18:30");
      await expect(page.getByLabel("Minutes")).toHaveValue("45");
      await expect(page.getByLabel("Note (optional)")).toHaveValue("Cash only");
    },
    notice: "You were adding Ramen to Tue, Oct 5.",
    secret: "Cash only",
    submit: "Save",
  },
  {
    name: "Edit stop",
    type: async (page) => {
      await button(page, "Edit Lunch").click();
      await page.getByLabel("Note (optional)").fill("Window seat");
    },
    check: async (page) => {
      await expect(dialog(page)).toHaveAccessibleName("Edit stop");
      await expect(title(page)).toHaveValue("Lunch");
      await expect(page.getByLabel("Note (optional)")).toHaveValue("Window seat");
    },
    notice: "You were editing Lunch.",
    secret: "Window seat",
    submit: "Save",
  },
  {
    name: "Move",
    type: async (page) => {
      await button(page, "Move Lunch").click();
      await dialog(page).getByLabel("Day").selectOption({ label: "Day 4, Thu, Oct 7" });
    },
    check: async (page) => {
      await expect(dialog(page)).toHaveAccessibleName("Move Lunch");
      await expect(dialog(page).getByLabel("Day")).toHaveValue("2027-10-07");
    },
    notice: "You were moving Lunch.",
    secret: "/move/",
    submit: "Move",
  },
];

/** Back in the form after a reload or a sign-in: it is open already, or the trip's screen offers it. */
async function goOn(page: Page, form: Form): Promise<void> {
  if (form.notice !== null) {
    await expect(unfinished(page)).toContainText(form.notice);
    await expect(dialog(page)).toHaveCount(0);
    await button(page, "Continue").click();
  }
  await expect(restored(page)).toBeVisible();
  await form.check(page);
}

test.describe("typed input survives", () => {
  for (const form of FORMS) {
    test(`${form.name}: a reload and an expired sign-in`, async ({ page, device }) => {
      const { url } = await tripWithStops(device);
      const writes = trackWrites(page);
      await page.goto(url);
      await form.type(page);
      await expect(restored(page)).toHaveCount(0);
      await page.reload();
      await goOn(page, form);

      // It is in this tab's session storage and nowhere else.
      const { tab, browser, url: address } = await kept(page);
      expect(tab).toContain(form.secret);
      expect(browser).toBe("{}");
      expect(decodeURIComponent(address)).not.toContain(form.secret);

      // The save itself finds out that the sign-in ran out. Nothing was applied.
      await expireSignIn(page);
      await button(page, form.submit).click();
      await signInAgain(page);
      await goOn(page, form);
      await expect(page.getByText(UNKNOWN)).toHaveCount(0);
      await button(page, form.submit).click();
      await expect(page.locator("form")).toHaveCount(0);
      expect(writes).toHaveLength(2);
      expect(writes[1]?.key).not.toBe(writes[0]?.key);
      await expectNoDraft(page, "after a save");
      await expect(unfinished(page)).toHaveCount(0);
    });

    test(`${form.name}: the way out deletes it`, async ({ page, device }) => {
      const { url } = await tripWithStops(device);
      const before = await device.trips();
      const writes = trackWrites(page);
      await page.goto(url);
      await form.type(page);
      expect((await kept(page)).tab).toContain(form.secret);
      await button(page, "Cancel").click();
      await expect(button(page, "Cancel")).toHaveCount(0);
      await expectNoDraft(page, "after Cancel");
      await page.reload();
      await expect(accountButton(page)).toBeVisible();
      await expect(unfinished(page)).toHaveCount(0);

      await page.goto(url);
      await form.type(page);
      if (form.notice !== null) {
        await page.reload();
        await button(page, "Discard").click();
        await expect(page.getByRole("status")).toHaveText("Discarded what you typed");
        await expect(button(page, "Add stop")).toBeFocused();
        await expect(unfinished(page)).toHaveCount(0);
        await expectNoDraft(page, "after Discard");
        await form.type(page);
        // The screen behind an open dialog can't be used, so the traveler goes back to it first.
        await page.reload();
        await expect(unfinished(page)).toHaveCount(1);
      }
      await signOutFromMenu(page);
      await expect(button(page, "Continue to sign-in")).toBeVisible();
      await expectNoDraft(page, "after Sign out");
      expect(writes).toHaveLength(0);
      await signInAgain(page);
      await expect(unfinished(page)).toHaveCount(0);
      await expect(restored(page)).toHaveCount(0);
      expect(await device.trips()).toEqual(before);
    });

    test(`${form.name}: applied, the answer lost, then a 401: the same key leaves one change`, async ({
      page,
      device,
    }) => {
      const { id, lunch, url } = await tripWithStops(device);
      const writes = trackWrites(page);
      await page.goto(url);
      await form.type(page);
      const { applied } = await loseNextAnswer(page);
      await button(page, form.submit).click();
      expect([200, 201]).toContain((await applied).status);
      await expect(page.getByText(UNKNOWN)).toBeVisible();
      const after = await device.read(id);
      const trips = (await device.trips()).length;

      await expireSignIn(page);
      await button(page, "Try again").click();
      await signInAgain(page);
      if (form.notice !== null) await expect(unfinished(page)).toContainText(UNKNOWN);
      await goOn(page, form);

      // Locked, as it was when the answer got lost. The trip forms are long, so they say it on top.
      await expect(page.getByText("The last save got no answer")).toHaveCount(
        form.notice === null ? 1 : 0,
      );
      await expect(page.getByRole("alert")).toContainText(UNKNOWN);
      const fields = page.locator("form").locator("input, select, textarea");
      expect(await fields.count()).toBeGreaterThan(0);
      for (const field of await fields.all()) await expect(field).toBeDisabled();
      await expect(button(page, "Close")).toBeVisible();
      await expect(button(page, form.submit)).toHaveCount(0);
      expect(writes).toHaveLength(2);

      const status = form.name === "New trip" ? 201 : 200;
      expect(await tryAgain(page)).toEqual({ status, replayed: "true" });
      await expect(page.getByText(UNKNOWN)).toHaveCount(0);
      await expect(button(page, "Try again")).toHaveCount(0);
      expect(writes).toHaveLength(3);
      expect(writes[1]).toEqual(writes[0]);
      expect(writes[2]).toEqual(writes[0]);
      expect(await device.read(id)).toEqual(after);
      expect(await device.trips()).toHaveLength(trips);
      await expectNoDraft(page, "after the save");
      if (form.name === "Add stop") {
        const stopId = changeIn(writes[0]).id;
        await expect(page.locator(`[id*="${stopId}"]`).first()).toBeVisible();
        await expect(stopCard(page, "Ramen")).toBeFocused();
        expect(await stopTitles(page)).toEqual(["Breakfast", "Lunch", "Ramen"]);
      }
      if (form.name === "Move") {
        await expect(page.getByRole("status")).toHaveText("Moved Lunch to Day 4, Thu, Oct 7");
        expect(after.stops.find((stop) => stop.id === lunch.id)?.date).toBe("2027-10-07");
      }
    });

    test(`${form.name}: a request older than 23 hours offers only Close`, async ({
      page,
      device,
    }) => {
      const { url } = await tripWithStops(device);
      const writes = trackWrites(page);
      await page.goto(url);
      await form.type(page);
      const { applied } = await loseNextAnswer(page);
      await button(page, form.submit).click();
      await applied;
      await expect(button(page, "Try again")).toBeVisible();

      await page.clock.setSystemTime(Date.now() + 23 * 60 * 60 * 1000);
      await page.reload();
      await goOn(page, form);
      await expect(page.getByRole("alert")).toContainText("It was too long ago to send again");
      await expect(button(page, "Try again")).toHaveCount(0);
      await expect(button(page, form.submit)).toHaveCount(0);
      await expect(button(page, "Close")).toBeVisible();
      // The keyboard can't submit it either.
      await page.locator("form").evaluate((found) => (found as HTMLFormElement).requestSubmit());
      await page.waitForTimeout(200);
      expect(writes).toHaveLength(1);

      await button(page, "Close").click();
      await expect(button(page, "Close")).toHaveCount(0);
      await expectNoDraft(page, "after Close");
      await page.reload();
      await expect(accountButton(page)).toBeVisible();
      await expect(unfinished(page)).toHaveCount(0);
      expect(writes).toHaveLength(1);
    });

    test(`${form.name}: a reload while the save is on its way: the same key leaves one change`, async ({
      page,
      device,
    }) => {
      const { id, url } = await tripWithStops(device);
      const writes = trackWrites(page);
      await page.goto(url);
      await form.type(page);
      // The API applies it, and its answer is held until the page has reloaded.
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
      await button(page, form.submit).click();
      expect([200, 201]).toContain(await applied.promise);
      const after = await device.read(id);
      const trips = (await device.trips()).length;
      // Still sending when the page goes, not already showing an unknown result.
      await expect(button(page, "Saving")).toBeVisible();
      await page.reload();
      reloaded.resolve();

      await goOn(page, form);
      await expect(page.getByRole("alert")).toContainText(UNKNOWN);
      const fields = page.locator("form").locator("input, select, textarea");
      expect(await fields.count()).toBeGreaterThan(0);
      for (const field of await fields.all()) await expect(field).toBeDisabled();
      await expect(button(page, form.submit)).toHaveCount(0);
      expect(writes).toHaveLength(1);

      const status = form.name === "New trip" ? 201 : 200;
      expect(await tryAgain(page)).toEqual({ status, replayed: "true" });
      await expect(button(page, "Try again")).toHaveCount(0);
      expect(writes).toHaveLength(2);
      expect(writes[1]).toEqual(writes[0]);
      expect(await device.read(id)).toEqual(after);
      expect(await device.trips()).toHaveLength(trips);
      await expectNoDraft(page, "after the save");
    });
  }

  test("a removal whose answer is lost comes back as the question, and is applied once", async ({
    page,
    device,
  }) => {
    const { id, url } = await tripWithStops(device);
    const writes = trackWrites(page);
    await page.goto(url);
    await button(page, "Edit Lunch").click();
    await button(page, "Remove stop").click();
    const { applied } = await loseNextAnswer(page);
    await button(page, "Remove").click();
    await applied;
    await expect(page.getByText(UNKNOWN)).toBeVisible();
    await page.reload();
    await expect(stopCards(page)).toHaveCount(1);
    await expect(unfinished(page)).toContainText("You were editing Lunch.");
    await button(page, "Continue").click();
    await expect(dialog(page)).toContainText("Remove Lunch");
    expect(await tryAgain(page)).toEqual({ status: 200, replayed: "true" });
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.getByRole("status")).toHaveText("Removed Lunch");
    expect(writes[1]).toEqual(writes[0]);
    expect((await device.read(id)).stops.map((stop) => stop.title)).toEqual(["Breakfast"]);
    await expectNoDraft(page);
  });

  test("another traveler on the same tab gets an empty form, and the draft is gone", async ({
    page,
    device: _signedIn,
  }) => {
    const { everyday, fresh } = tripTravelers();
    const [form] = FORMS as [Form];
    const me = (url: URL) => url.pathname === "/v1/me";
    for (const landing of ["/trips/new", "/"]) {
      await form.type(page);
      await expireSignIn(page);
      await page.goto(landing);
      await startSignIn(page);
      // Held, so nobody is confirmed yet: nothing shows, and nothing is deleted.
      const confirm = Promise.withResolvers<void>();
      await page.route(me, async (route) => {
        await confirm.promise;
        await route.continue();
      });
      await page.getByRole("button", { name: `Sign in as ${fresh.name}` }).click();
      await page.waitForURL((url) => url.pathname === landing);
      await page.waitForTimeout(200);
      await expect(title(page)).toHaveCount(0);
      expect((await kept(page)).tab).toContain(form.secret);
      confirm.resolve();

      await expect(accountButton(page)).toBeVisible();
      await expect.poll(async () => (await kept(page)).tab).toBe("{}");
      if (landing === "/") await page.getByRole("link", { name: "New trip" }).click();
      await expect(title(page)).toHaveValue("");
      await expect(page.getByLabel("City", { exact: true })).toHaveValue("");
      await expect(restored(page)).toHaveCount(0);
      await page.unrouteAll();
      await signOutFromMenu(page);
      await signInAgain(page, everyday);
      await page.goto("/trips/new");
      await expect(title(page)).toHaveValue("");
    }
  });

  test("a restored trip form follows what changed meanwhile, and keeps what was typed", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const [tokyo] = (await device.read(id)).cities;
    if (tokyo === undefined) throw new Error("no city");
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}/edit`);
    await title(page).fill("Autumn with Mum");
    await device.change(id, { type: "city.update", cityId: tokyo.id, name: "Yokohama" });
    await page.reload();
    await expect(restored(page)).toBeVisible();
    await expect(title(page)).toHaveValue("Autumn with Mum");
    await expect(page.getByRole("textbox", { name: "City 1" })).toHaveValue("Yokohama");
    await button(page, "Save").click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Autumn with Mum");
    expect(changeIn(writes[0])).toEqual({ type: "trip.update", title: "Autumn with Mum" });
  });

  test("a restored trip form changes no date, then follows the city before", async ({
    page,
    device: _signedIn,
  }) => {
    const city = (position: number) =>
      page.getByRole("group", { name: `City ${position}`, exact: true });
    await page.goto("/trips/new");
    await title(page).fill("Kansai test trip");
    await page.getByLabel("City", { exact: true }).fill("Tokyo");
    await page.getByLabel("First day").fill("2027-02-17");
    await page.getByLabel("Last day").fill("2027-02-21");
    await button(page, "Add city").click();
    await page.getByLabel("City 2", { exact: true }).fill("Kyoto");
    await expect(city(2).getByLabel("First day")).toHaveValue("2027-02-21");
    await city(2).getByLabel("First day").fill("");
    await expect(city(2).getByLabel("First day")).toHaveValue("");
    await page.reload();
    await expect(restored(page)).toBeVisible();
    await expect(page.getByLabel("City 2", { exact: true })).toHaveValue("Kyoto");
    await expect(city(1).getByLabel("First day")).toHaveValue("2027-02-17");
    await expect(city(1).getByLabel("Last day")).toHaveValue("2027-02-21");
    await expect(city(2).getByLabel("First day")).toHaveValue("");

    await city(1).getByLabel("Last day").fill("2027-02-22");
    await expect(city(2).getByLabel("First day")).toHaveValue("2027-02-22");
  });

  test("a refused restored request unlocks the form for a new save", async ({ page, device }) => {
    const { id, lunch, url } = await tripWithStops(device);
    const writes = trackWrites(page);
    await page.goto(url);
    await fillNewStop(page, { title: "Ramen" });
    // Never reached the API. Ramen goes after Lunch, which another device removes meanwhile.
    await page.route(changesPath(id), (route) => route.abort("connectionreset"));
    await saveButton(page).click();
    await expect(page.getByText(UNKNOWN)).toBeVisible();
    await page.unrouteAll();
    expect(changeIn(writes[0])).toMatchObject({ type: "stop.add", afterStopId: lunch.id });
    await device.change(id, { type: "stop.remove", stopId: lunch.id });
    await page.reload();
    await button(page, "Continue").click();
    // The API itself refuses it: the stop it goes after is gone.
    const refused = page.waitForResponse((res) => isTripWrite(res.request()));
    await whileItRereads(page, id, () => button(page, "Try again").click());
    expect((await refused).status()).toBe(404);
    await expect(page.getByRole("alert")).toContainText("Not saved. The plan changed");
    await expect(title(page)).toBeEnabled();
    await page.reload();
    await expect(unfinished(page)).not.toContainText(UNKNOWN);
    await button(page, "Continue").click();
    await expect(title(page)).toHaveValue("Ramen");
    await saveButton(page).click();
    await expect(stopCard(page, "Ramen")).toBeVisible();
    expect(writes).toHaveLength(3);
    expect(writes[1]).toEqual(writes[0]);
    expect(writes[2]?.key).not.toBe(writes[0]?.key);
    expect((await device.read(id)).stops.map((found) => found.title)).toEqual([
      "Breakfast",
      "Ramen",
    ]);
  });

  test("several unfinished dialogs are each named, and one opens on its own day", async ({
    page,
    device,
  }) => {
    const { url } = await tripWithStops(device);
    await page.goto(url);
    const [, , , edit, move] = FORMS as [Form, Form, Form, Form, Form];
    for (const form of [edit, move]) {
      await form.type(page);
      await page.reload();
    }
    await expect(unfinished(page)).toHaveCount(2);
    await page.getByRole("link", { name: /^Sat 9/ }).click();
    await expect(day(page)).toContainText("Sat, Oct 9");
    await unfinished(page)
      .filter({ hasText: "You were editing Lunch." })
      .getByRole("button", { name: "Continue" })
      .click();
    await edit.check(page);
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(day(page)).toContainText("Tue, Oct 5");
    await expect(button(page, "Edit Lunch")).toBeFocused();
    await expect(unfinished(page)).toHaveCount(1);

    // Opened from the card instead: the same draft.
    await button(page, "Move Lunch").click();
    await expect(restored(page)).toBeVisible();
    await move.check(page);
  });

  test("a form that opens and closes with nothing typed leaves nothing", async ({
    page,
    device,
  }) => {
    const { url } = await tripWithStops(device);
    await page.goto(url);
    for (const name of ["Add stop", "Edit Lunch", "Move Lunch"]) {
      await button(page, name).click();
      await expect(dialog(page)).toBeVisible();
      await expectNoDraft(page, name);
      await page.reload();
      await expect(stopCards(page)).toHaveCount(2);
      await expect(unfinished(page)).toHaveCount(0);
    }
    for (const path of ["/trips/new", url.replace("?day=2027-10-05", "/edit")]) {
      await page.goto(path);
      await expect(title(page)).toBeVisible();
      await expectNoDraft(page, path);
    }
  });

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
    test(`storage that is ${name} never breaks a form`, async ({ page, device }) => {
      const { url } = await tripWithStops(device);
      const errors: Error[] = [];
      page.on("pageerror", (error) => errors.push(error));
      await page.addInitScript(breakIt);
      for (const form of FORMS) {
        await page.goto(url);
        await form.type(page);
        await button(page, form.submit).click();
        await expect(page.locator("form")).toHaveCount(0);
        await expect(page.getByText("Not saved")).toHaveCount(0);
        await expect(accountButton(page)).toBeVisible();
      }
      expect(errors).toEqual([]);
      const [trip] = await device.trips();
      expect((await device.trips()).map((found) => found.title).sort()).toEqual([
        "Autumn with Mum",
        "Hanami again",
      ]);
      expect(trip).toBeDefined();
    });
  }

  test("the notice fits a phone, reads in both themes and works from the keyboard", async ({
    page,
    device,
  }) => {
    const { url } = await tripWithStops(device);
    await page.goto(url);
    await fillNewStop(page, { title: "Ramen" });
    await loseNextAnswer(page);
    await saveButton(page).click();
    await expect(page.getByText(UNKNOWN)).toBeVisible();
    await page.reload();
    await expect(unfinished(page)).toBeVisible();
    await expectTouchable(page, "unfinished stop");
    await expectContrast(page, "unfinished stop", "main");
    await expect(button(page, "Continue")).toHaveAccessibleDescription(
      "You were adding Ramen to Tue, Oct 5. We can't tell if this was saved. Continue to check it.",
    );
    await tabTo(page, button(page, "Continue"));
    await page.keyboard.press("Enter");
    await expect(restored(page)).toBeVisible();
    await expectTouchable(page, "restored stop");
    await expectContrast(page, "restored stop");
  });
});
