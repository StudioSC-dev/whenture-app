import type { Page } from "@playwright/test";
import {
  changesPath,
  day,
  exampleTrip,
  expect,
  fillNewStop,
  newStop,
  PHONE,
  rewriteTrip,
  saveButton,
  stopCard,
  stopTitles,
  test,
  tripPath,
} from "./support.ts";

test.use(PHONE);

const dayHeading = (page: Page) => day(page).getByRole("heading", { level: 2 });
const days = (page: Page) => page.getByRole("navigation", { name: "Days" });

test.describe("trip screen shows the right day", () => {
  test("the day is in the URL, survives a reload, and falls back to the first day", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await device.change(id, newStop("Lunch"), newStop("Dinner"), {
      type: "day.set",
      date: "2027-10-05",
      theme: "Old town",
    });
    await page.goto(`/trips/${id}?day=2027-10-08`);
    await expect(dayHeading(page)).toHaveText("Day 5 · Fri, Oct 8");
    await expect(day(page)).toContainText("Bangkok");
    await expect(page.getByText("Oct 4 to 12, 2027 · 8 nights")).toBeVisible();

    await days(page).getByRole("link", { name: "Tue 5, 2 stops" }).click();
    await expect(dayHeading(page)).toHaveText("Day 2 · Tue, Oct 5");
    await expect(day(page)).toContainText("Tokyo");
    await expect(day(page)).toContainText("Old town");
    expect(new URL(page.url()).searchParams.get("day")).toBe("2027-10-05");
    await page.reload();
    await expect(dayHeading(page)).toHaveText("Day 2 · Tue, Oct 5");
    await expect(days(page).getByRole("link", { name: "Tue 5, 2 stops" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    for (const wrong of ["2030-01-01", "x", "unscheduled"]) {
      await page.goto(`/trips/${id}?day=${wrong}`);
      await expect(dayHeading(page), wrong).toHaveText("Day 1 · Mon, Oct 4");
    }
  });

  test("a day between two cities says No city", async ({ page, device }) => {
    const trip = exampleTrip();
    const [tokyo, bangkok] = trip.cities ?? [];
    if (!tokyo || !bangkok) throw new Error("the example trip has two cities");
    tokyo.endDate = "2027-10-06";
    const id = await device.create(trip);
    await page.goto(`/trips/${id}?day=2027-10-07`);
    await expect(dayHeading(page)).toHaveText("Day 4 · Thu, Oct 7");
    await expect(day(page)).toContainText("No city");
    await expect(day(page)).not.toContainText("Tokyo");
  });

  test("stops with no day are under No day yet, and another zone is named", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await device.change(
      id,
      newStop("Call the hotel", { fixedStartLocal: "19:30", tz: "Asia/Bangkok" }),
      newStop("Onsen", { date: null }),
    );
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(stopCard(page, "Call the hotel")).toContainText("7:30 PM, Bangkok time");
    await days(page).getByRole("link", { name: "No day yet, 1 stop" }).click();
    await expect(dayHeading(page)).toHaveText("No day yet");
    expect(await stopTitles(page)).toEqual(["Onsen"]);
  });

  test("an unknown trip and a malformed id say Trip not found, with a link back", async ({
    page,
    device: _signedIn,
  }) => {
    for (const id of [exampleTrip().id, "not-a-trip"]) {
      await page.goto(`/trips/${id}`);
      await expect(page.getByRole("heading", { name: "Trip not found" }), id).toBeVisible();
      await page.getByRole("link", { name: "Go to your trips" }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Your trips" })).toBeVisible();
    }
  });

  test("a 500 shows an error, and Try again recovers", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    let failed = 0;
    await page.route(tripPath(id), (route) => {
      failed++;
      return route.fulfill({ status: 500, body: "{}" });
    });
    await page.goto(`/trips/${id}`);
    // A failed load is tried twice more, after 1 and 3 seconds, before the error shows.
    await expect(page.getByRole("alert")).toContainText("Your trip could not be loaded.", {
      timeout: 10_000,
    });
    expect(failed).toBe(3);
    await page.unrouteAll();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Autumn test trip" })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("any role but admin and co-admin reads the plan with no editing controls", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await device.change(id, newStop("Lunch", { note: "Soba" }));
    const address = `/trips/${id}?day=2027-10-05`;
    await page.goto(address);
    const controls = page.getByRole("button", { name: /Add stop|Edit/ });
    await expect(controls).toHaveCount(2);

    for (const role of ["viewer", "guest"]) {
      await page.unrouteAll();
      await rewriteTrip(page, id, (plan) => {
        plan.trip.role = role;
      });
      await page.goto(address);
      await expect(stopCard(page, "Lunch"), role).toContainText("Soba");
      await expect(controls, role).toHaveCount(0);
      await expect(page.getByRole("main").getByRole("button"), role).toHaveCount(0);
    }
  });

  test("losing the editing role closes an open dialog and says why", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await device.change(id, newStop("Lunch"));
    for (const role of ["viewer", "guest"]) {
      await page.unrouteAll();
      await page.goto(`/trips/${id}?day=2027-10-05`);
      await page.getByRole("button", { name: "Edit Lunch" }).click();
      await page.getByLabel("Note (optional)").fill("Soba");
      await rewriteTrip(page, id, (plan) => {
        plan.trip.role = role;
      });
      await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
      await expect(page.getByRole("button", { name: /Add stop|Edit|Save|Remove/ })).toHaveCount(0);
      await expect(page.getByRole("dialog"), role).toHaveCount(0);
      await expect(page.getByRole("status")).toHaveText(
        "Your role on this trip no longer allows changes",
      );
      await expect(page.getByRole("heading", { level: 1 }), role).toBeFocused();
    }
  });

  test("a save refused because the role changed closes the dialog too", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "Lunch" });
    await page.route(changesPath(id), (route) =>
      route.fulfill({
        status: 403,
        contentType: "application/problem+json",
        body: JSON.stringify({ type: "about:blank", title: "No", status: 403, code: "forbidden" }),
      }),
    );
    await rewriteTrip(page, id, (plan) => {
      plan.trip.role = "viewer";
    });
    await saveButton(page).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("status")).toHaveText(
      "Your role on this trip no longer allows changes",
    );
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    expect((await device.read(id)).stops).toEqual([]);
  });

  test("coming back to the app shows what changed on another device", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(page.getByText("Nothing planned yet")).toBeVisible();
    await device.change(id, newStop("Lunch"));
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await expect(stopCard(page, "Lunch")).toBeVisible();

    await page.getByRole("link", { name: "Your trips" }).click();
    await expect(page.getByRole("listitem")).toHaveCount(1);
    await device.create(exampleTrip({ title: "Second trip" }));
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await expect(page.getByRole("heading", { name: "Second trip" })).toBeVisible();
  });
});
