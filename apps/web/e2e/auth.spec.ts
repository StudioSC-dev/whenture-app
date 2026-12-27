import { expect, test } from "@playwright/test";
import {
  DESTINATION_ID,
  monthBody,
  navigateInApp,
  problem,
  signIn,
  signOut as signOutFromMenu,
  trackApiRequests,
} from "./helpers.ts";
import { yearBody } from "./year/fixtures.ts";

const INVALID_URL = "/destinations/not-a-uuid/month?month=2027-13&cabin=steerage";
const VALID_URL = `/destinations/${DESTINATION_ID}/month?month=2027-02&origin=MNL&cabin=economy`;

test.describe("dev bearer stays in memory and is sent on every request", () => {
  test("after sign-in all four storages are empty, the URL has no token and every call carries the bearer", async ({
    page,
    context,
  }) => {
    const token = `dev-token-${Math.random().toString(36).slice(2)}.payload.signature`;
    const authorization: (string | undefined)[] = [];
    await page.route("**/v1/**", async (route) => {
      authorization.push(route.request().headers().authorization);
      const isYear = new URL(route.request().url()).pathname === "/v1/year";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(isYear ? yearBody : monthBody),
      });
    });

    await page.goto("/");
    await signIn(page, token);
    await expect(page.getByTestId("year-heading")).toBeVisible();

    await navigateInApp(page, VALID_URL);
    await expect(page.getByTestId("month-days")).toBeVisible();
    await navigateInApp(page, VALID_URL.replace("2027-02", "2027-03"));
    await expect.poll(() => authorization.length).toBe(3);
    expect(authorization).toEqual([`Bearer ${token}`, `Bearer ${token}`, `Bearer ${token}`]);

    const storage = await page.evaluate(async () => ({
      local: window.localStorage.length,
      session: window.sessionStorage.length,
      databases: (await window.indexedDB.databases()).length,
      cookie: document.cookie,
    }));
    expect(storage).toEqual({ local: 0, session: 0, databases: 0, cookie: "" });
    expect(await context.cookies()).toEqual([]);
    expect(page.url()).not.toContain(token);
    expect(new URL(page.url()).search).not.toContain("token");
  });
});

test.describe("missing or rejected bearer returns to sign-in", () => {
  test("a protected route without a bearer shows sign-in and makes no request, then a 401 returns to sign-in", async ({
    page,
  }) => {
    const requests = trackApiRequests(page);
    await page.route("**/v1/**", (route) => route.fulfill(problem("unauthenticated", 401)));

    await page.goto(INVALID_URL);
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expect(page.getByTestId("route-error")).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(requests).toHaveLength(0);

    await signIn(page, "rejected-token");
    // Valid bearer present now: the invalid inputs are reported and still nothing is requested.
    await expect(page.getByTestId("route-error")).toHaveAttribute(
      "data-error-kind",
      "invalid_input",
    );
    expect(requests).toHaveLength(0);

    await navigateInApp(page, VALID_URL);
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    expect(requests).toHaveLength(1);
    await expect(page.getByTestId("month-heading")).toHaveCount(0);
  });
});

test.describe("sign-out and a new bearer never reuse an earlier result", () => {
  test("after signing out, a rejected bearer on the same month URL makes its own request and returns to sign-in", async ({
    page,
  }) => {
    const requests = trackApiRequests(page);
    await page.route("**/v1/**", (route) =>
      route.request().headers().authorization === "Bearer good-token"
        ? route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(monthBody),
          })
        : route.fulfill(problem("unauthenticated", 401)),
    );
    await page.goto(VALID_URL);
    await signIn(page, "good-token");
    await expect(page.getByTestId("month-days")).toBeVisible();
    expect(requests).toHaveLength(1);

    await signOutFromMenu(page);
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await signIn(page, "rejected-token");
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expect(page.getByTestId("month-days")).toHaveCount(0);
    expect(requests).toHaveLength(2);
  });
});
