import { expect, test } from "@playwright/test";
import {
  DESTINATION_ID,
  MONTH_URL,
  monthBody,
  navigateInApp,
  problem,
  signIn,
  trackApiRequests,
} from "./helpers.ts";
import { yearBody } from "./year/fixtures.ts";

test.describe("month route validates its inputs and requests the month once", () => {
  test("a valid URL renders the heading and sends exactly one request with the inputs", async ({
    page,
  }) => {
    const requests = trackApiRequests(page);
    await page.route("**/v1/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(monthBody),
      }),
    );
    await page.goto(MONTH_URL);
    await signIn(page, "any-bearer");
    const heading = page.getByRole("heading", { level: 1 });
    await expect(heading).toHaveAttribute("data-destination-id", DESTINATION_ID);
    await expect(heading).toHaveAttribute("data-month", "2027-02");
    await expect(page.getByTestId("month-days")).toBeVisible();
    await page.waitForTimeout(500);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.pathname).toBe(`/v1/destinations/${DESTINATION_ID}/month`);
    expect(Object.fromEntries(request?.searchParams ?? [])).toEqual({
      month: "2027-02",
      origin: "MNL",
      cabin: "economy",
    });
  });

  for (const [name, url] of [
    [
      "an invalid month",
      `/destinations/${DESTINATION_ID}/month?month=2027-13&origin=MNL&cabin=economy`,
    ],
    [
      "an invalid cabin",
      `/destinations/${DESTINATION_ID}/month?month=2027-02&origin=MNL&cabin=steerage`,
    ],
    [
      "a quoted origin",
      `/destinations/${DESTINATION_ID}/month?month=2027-02&origin=%22MNL%22&cabin=economy`,
    ],
    ["a missing origin", `/destinations/${DESTINATION_ID}/month?month=2027-02&cabin=economy`],
    [
      "an invalid destination id",
      "/destinations/not-a-uuid/month?month=2027-02&origin=MNL&cabin=economy",
    ],
  ] as const) {
    test(`${name} renders the typed error state and sends no request`, async ({ page }) => {
      const requests = trackApiRequests(page);
      await page.route("**/v1/**", (route) => route.abort());
      await page.goto(url);
      await signIn(page, "any-bearer");
      await expect(page.getByTestId("route-error")).toHaveAttribute(
        "data-error-kind",
        "invalid_input",
      );
      await page.waitForTimeout(300);
      expect(requests).toHaveLength(0);
    });
  }

  test("a 404 not_found problem renders the not_found state after one request", async ({
    page,
  }) => {
    const requests = trackApiRequests(page);
    await page.route("**/v1/**", (route) => route.fulfill(problem("not_found", 404)));
    await page.goto(MONTH_URL);
    await signIn(page, "any-bearer");
    await expect(page.getByTestId("route-error")).toHaveAttribute("data-error-kind", "not_found");
    await page.waitForTimeout(500);
    expect(requests).toHaveLength(1);
  });

  test("a network failure renders the generic request error after three requests", async ({
    page,
  }) => {
    const requests = trackApiRequests(page);
    await page.route("**/v1/**", (route) => route.abort("connectionrefused"));
    await page.goto(MONTH_URL);
    await signIn(page, "any-bearer");
    // A failed load is tried three times (waits of 1 s and 3 s) before the error shows.
    await expect(page.getByTestId("route-error")).toHaveAttribute(
      "data-error-kind",
      "request_error",
      { timeout: 10_000 },
    );
    await page.waitForTimeout(500);
    expect(requests).toHaveLength(3);
  });

  test("an HTTP 502 without an API problem body renders the generic request error after three requests", async ({
    page,
  }) => {
    const requests = trackApiRequests(page);
    await page.route("**/v1/**", (route) =>
      route.fulfill({ status: 502, contentType: "text/html", body: "<h1>Bad Gateway</h1>" }),
    );
    await page.goto(MONTH_URL);
    await signIn(page, "any-bearer");
    // A failed load is tried three times (waits of 1 s and 3 s) before the error shows.
    await expect(page.getByTestId("route-error")).toHaveAttribute(
      "data-error-kind",
      "request_error",
      { timeout: 10_000 },
    );
    await page.waitForTimeout(500);
    expect(requests).toHaveLength(3);
  });

  test("leaving and revisiting the same URL makes one fresh request per navigation (3 in total)", async ({
    page,
  }) => {
    const requests = trackApiRequests(page);
    await page.route("**/v1/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          new URL(route.request().url()).pathname === "/v1/year" ? yearBody : monthBody,
        ),
      }),
    );
    await page.goto(MONTH_URL);
    await signIn(page, "any-bearer");
    await expect(page.getByTestId("month-days")).toBeVisible();
    await navigateInApp(page, "/");
    await expect(page.getByTestId("year-heading")).toBeVisible();
    await navigateInApp(page, MONTH_URL);
    await expect(page.getByTestId("month-days")).toBeVisible();
    await page.waitForTimeout(500);
    expect(requests.map((url) => url.pathname)).toEqual([
      `/v1/destinations/${DESTINATION_ID}/month`,
      "/v1/year",
      `/v1/destinations/${DESTINATION_ID}/month`,
    ]);
  });

  test("reconnecting after a failure does not refetch (still one request)", async ({
    page,
    context,
  }) => {
    const requests = trackApiRequests(page);
    await page.route("**/v1/**", (route) => route.fulfill(problem("not_found", 404)));
    await page.goto(MONTH_URL);
    await signIn(page, "any-bearer");
    await expect(page.getByTestId("route-error")).toHaveAttribute("data-error-kind", "not_found");
    await context.setOffline(true);
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForTimeout(500);
    expect(requests).toHaveLength(1);
  });
});
