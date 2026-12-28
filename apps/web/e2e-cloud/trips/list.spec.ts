import type { TripList } from "../../src/api/trips.ts";
import { exampleTrip, expect, PHONE, signIn, test, tripTravelers } from "./support.ts";

test.use(PHONE);

const isList = (url: URL) => url.pathname === "/v1/trips";

test.describe("trip list shows every state", () => {
  test("a new traveler sees No trips yet and New trip", async ({ page }) => {
    const { fresh } = tripTravelers();
    const answer = page.waitForResponse((res) => isList(new URL(res.url())));
    await signIn(page, fresh);
    expect(((await (await answer).json()) as TripList).trips).toEqual([]);
    await expect(page.getByTestId("trips-empty")).toContainText("No trips yet");
    await expect(page.getByTestId("trips-empty")).toHaveAttribute("data-user-id", fresh.userId);
    await page.getByRole("link", { name: "New trip" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "New trip" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/trips/new");
  });

  test("cards show title, dates, nights and status, newest first, and open their trip", async ({
    page,
    device,
  }) => {
    const autumn = await device.create(exampleTrip());
    await device.create(
      exampleTrip({
        title: "New Year in Taipei",
        status: "booked",
        startDate: "2027-12-28",
        endDate: "2028-01-02",
        cities: [],
      }),
    );
    const { id } = exampleTrip();
    await device.create({ id, title: "Somewhere warm" });
    await page.goto("/");

    const cards = page.getByRole("list", { name: "Your trips" }).getByRole("listitem");
    await expect(cards).toHaveCount(3);
    expect(await cards.getByRole("heading").allTextContents()).toEqual([
      "Somewhere warm",
      "New Year in Taipei",
      "Autumn test trip",
    ]);
    await expect(cards.nth(0)).toContainText("No dates yet");
    await expect(cards.nth(0)).not.toContainText("night");
    await expect(cards.nth(1)).toContainText("Booked");
    await expect(cards.nth(1)).toContainText("Dec 28, 2027 to Jan 2, 2028 · 5 nights");
    await expect(cards.nth(2)).toContainText("Planning");
    await expect(cards.nth(2)).toContainText("Oct 4 to 12, 2027 · 8 nights");

    await cards.nth(2).getByRole("link").click();
    await expect(page.getByRole("heading", { level: 1, name: "Autumn test trip" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(`/trips/${autumn}`);

    // No dates and no cities: it opens, and has no day to add a stop to.
    await page.getByRole("link", { name: "Your trips" }).click();
    await cards.nth(0).getByRole("link").click();
    await expect(page.getByRole("heading", { level: 1, name: "Somewhere warm" })).toBeVisible();
    await expect(page.getByText("No dates yet")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add stop" })).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("an unknown status reads as plain words, and a next page says 100 are shown", async ({
    page,
    device,
  }) => {
    await device.create(exampleTrip());
    let asked: string | null = null;
    await page.route(isList, async (route) => {
      asked = new URL(route.request().url()).searchParams.get("limit");
      const response = await route.fetch();
      const list = (await response.json()) as TripList;
      for (const trip of list.trips) trip.status = "on_hold";
      await route.fulfill({ response, json: { ...list, nextCursor: "next" } });
    });
    await page.goto("/");
    await expect(page.getByText("On hold")).toBeVisible();
    await expect(page.getByText("Showing your 100 newest trips")).toBeVisible();
    expect(asked).toBe("100");
  });

  test("a held request says it is loading", async ({ page, device }) => {
    await device.create(exampleTrip());
    const release = Promise.withResolvers<void>();
    await page.route(isList, async (route) => {
      await release.promise;
      await route.continue();
    });
    await page.goto("/");
    await expect(page.getByText("Loading your trips")).toBeVisible();
    await expect(page.getByText("No trips yet")).toHaveCount(0);
    release.resolve();
    await expect(page.getByRole("heading", { name: "Autumn test trip" })).toBeVisible();
    await expect(page.getByText("Loading your trips")).toHaveCount(0);
  });

  test("a failed request shows an error, and Try again recovers", async ({ page, device }) => {
    await device.create(exampleTrip());
    let failed = 0;
    await page.route(isList, (route) => {
      failed++;
      return route.fulfill({ status: 500, body: "{}" });
    });
    await page.goto("/");
    // A failed load is tried twice more, after 1 and 3 seconds, before the error shows.
    await expect(page.getByText("Your trips could not be loaded.")).toBeVisible({
      timeout: 10_000,
    });
    expect(failed).toBe(3);
    await page.unrouteAll();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("heading", { name: "Autumn test trip" })).toBeVisible();
    await expect(page.getByText("could not be loaded")).toHaveCount(0);
  });

  test("offline shows an error rather than loading, and Try again recovers", async ({
    page,
    context,
    device,
  }) => {
    await device.create(exampleTrip());
    await page.goto("/trips/new");
    await context.setOffline(true);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(
      page.getByText("You're offline, so your trips could not be loaded."),
    ).toBeVisible();
    await expect(page.getByText("No trips yet")).toHaveCount(0);
    await context.setOffline(false);
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("heading", { name: "Autumn test trip" })).toBeVisible();
  });
});
