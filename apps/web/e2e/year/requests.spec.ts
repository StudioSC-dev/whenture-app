import { expect, test } from "@playwright/test";
import { navigateInApp, problem, signIn, signOut as signOutFromMenu } from "../helpers.ts";
import { gridYear, localYear } from "./fixtures.ts";
import {
  type ApiCall,
  expectSettled,
  gate,
  json,
  rowNames,
  SCHEMES,
  snap,
  trackApiCalls,
} from "./support.ts";

const INVALID_MONTH_URL = "/destinations/not-a-uuid/month?month=2027-13&origin=MNL&cabin=economy";

/** The call at `index` is `GET /v1/year` with exactly the given query string. */
function expectYearGet(calls: ApiCall[], index: number, search: string) {
  const call = calls[index];
  expect(call?.method).toBe("GET");
  expect(call?.url.pathname).toBe("/v1/year");
  expect(call?.url.search).toBe(search);
}

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("year route requests the year once", async ({ page }, testInfo) => {
      const calls = trackApiCalls(page);
      const bearers: (string | undefined)[] = [];
      const second = gate();
      const abandoned = gate();
      const overlapped = gate();
      let holdNext = false;
      await page.route("**/v1/**", async (route) => {
        const authorization = route.request().headers().authorization;
        bearers.push(authorization);
        if (authorization === "Bearer second-bearer") {
          await second.wait;
          return route.fulfill(problem("unauthenticated", 401));
        }
        if (holdNext) {
          // Held until the test lets it go; if it were ever used, the rows would differ.
          holdNext = false;
          await (calls.length > 4 ? overlapped : abandoned).wait;
          try {
            await route.fulfill(json(localYear(true)));
          } catch {
            // The page gave the request up, which is the point.
          }
          return;
        }
        return route.fulfill(json(gridYear));
      });

      // No bearer: the sign-in screen and no request at all.
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
      await page.waitForTimeout(300);
      expect(calls).toHaveLength(0);
      await snap(page, testInfo, "signed-out", scheme);

      // Sign-in: exactly one GET /v1/year with no query string, and nothing after it.
      await signIn(page, "first-bearer");
      const heading = page.getByRole("heading", { level: 1 });
      await expect(heading).toHaveText("Good time to go");
      await expect(heading).toHaveAttribute("data-testid", "year-heading");
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expectSettled(calls, 1, page);
      expectYearGet(calls, 0, "");
      await snap(page, testInfo, "grid", scheme);

      // An invalid month URL makes no request; coming back to / makes one fresh year request.
      await navigateInApp(page, INVALID_MONTH_URL);
      await expect(page.getByTestId("route-error")).toHaveAttribute(
        "data-error-kind",
        "invalid_input",
      );
      await snap(page, testInfo, "invalid-month", scheme);
      expect(calls).toHaveLength(1);
      await navigateInApp(page, "/");
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expectSettled(calls, 2, page);
      expectYearGet(calls, 1, "");
      await snap(page, testInfo, "grid-again", scheme);

      // In-app from / to /?local=false: a navigation of its own, with one fresh unfiltered request.
      await navigateInApp(page, "/?local=false");
      await expect(page.getByRole("switch", { name: "Show local" })).not.toBeChecked();
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expectSettled(calls, 3, page);
      expectYearGet(calls, 2, "");
      await snap(page, testInfo, "local-false-in-app", scheme);

      // Leaving / while its request is pending, then coming back: the abandoned request is given
      // up and the return makes its own request, whose rows are the ones shown.
      holdNext = true;
      await navigateInApp(page, "/");
      await expect.poll(() => calls.length).toBe(4);
      expectYearGet(calls, 3, "");
      await expect(page.getByTestId("year-loading")).toBeVisible();
      await navigateInApp(page, INVALID_MONTH_URL);
      await expect(page.getByTestId("route-error")).toHaveAttribute(
        "data-error-kind",
        "invalid_input",
      );
      await expect.poll(() => calls[3]?.failed).toBe(true);
      await navigateInApp(page, "/");
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expectSettled(calls, 5, page);
      expectYearGet(calls, 4, "");
      expect(await rowNames(page)).toEqual(["Tokyo", "Hong Kong"]);
      abandoned.release();
      await page.waitForTimeout(300);
      expect(await rowNames(page)).toEqual(["Tokyo", "Hong Kong"]);
      await snap(page, testInfo, "after-abandoned", scheme);

      // In-app from / to /?from=1999-01 (only an ignored key added), settled: its own request,
      // and the ignored key stays out of the API query.
      await navigateInApp(page, "/?from=1999-01");
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expectSettled(calls, 6, page);
      expectYearGet(calls, 5, "");

      // The same pair overlapping: / is still pending when /?from=1999-01 starts. The second
      // navigation makes its own request instead of joining the first, which is given up.
      holdNext = true;
      await navigateInApp(page, "/");
      await expect.poll(() => calls.length).toBe(7);
      expectYearGet(calls, 6, "");
      await expect(page.getByTestId("year-loading")).toBeVisible();
      await navigateInApp(page, "/?from=1999-01");
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expectSettled(calls, 8, page);
      expectYearGet(calls, 7, "");
      await expect.poll(() => calls[6]?.failed).toBe(true);
      expect(await rowNames(page)).toEqual(["Tokyo", "Hong Kong"]);
      overlapped.release();
      await page.waitForTimeout(300);
      expect(await rowNames(page)).toEqual(["Tokyo", "Hong Kong"]);
      await snap(page, testInfo, "after-overlap", scheme);

      // A new bearer on the same URL: the previous grid is gone while its own request is held.
      await signOutFromMenu(page);
      await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
      await signIn(page, "second-bearer");
      await expect.poll(() => calls.length).toBe(9);
      expectYearGet(calls, 8, "");
      await expect(page.getByTestId("year-loading")).toBeVisible();
      await expect(page.getByTestId("year-grid")).toHaveCount(0);
      await expect(page.getByTestId("year-row")).toHaveCount(0);
      await snap(page, testInfo, "new-bearer-pending", scheme);

      // The 401 returns to sign-in after exactly one request with the new bearer.
      second.release();
      await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
      await expectSettled(calls, 9, page);
      expect(bearers.filter((value) => value === "Bearer second-bearer")).toHaveLength(1);
      expect(bearers).toEqual([
        "Bearer first-bearer",
        "Bearer first-bearer",
        "Bearer first-bearer",
        "Bearer first-bearer",
        "Bearer first-bearer",
        "Bearer first-bearer",
        "Bearer first-bearer",
        "Bearer first-bearer",
        "Bearer second-bearer",
      ]);
      expect(calls.map((call) => call.method)).toEqual(Array(9).fill("GET"));
      await snap(page, testInfo, "unauthorized", scheme);
    });
  });
}
