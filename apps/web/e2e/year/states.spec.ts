import { expect, type Page, test } from "@playwright/test";
import { navigateInApp, problem, signIn, trackApiRequests } from "../helpers.ts";
import { emptyYear, gridYear } from "./fixtures.ts";
import { expectSettled, gate, json, SCHEMES, snap } from "./support.ts";

/** Longer than every retry delay TanStack Query would use (1 s, 2 s, 4 s, ... capped at 30 s). */
const RETRY_WINDOW_MS = 65_000;

type Mode = "hold" | "grid" | "empty" | "internal" | "network" | "bad_gateway";

const INVALID_MONTH_URL = "/destinations/not-a-uuid/month?month=2027-13&origin=MNL&cabin=economy";

async function expectError(page: Page, kind: string) {
  // A failed load is tried three times (waits of 1 s and 3 s) before the error shows.
  await expect(page.getByTestId("route-error")).toHaveAttribute("data-error-kind", kind, {
    timeout: 10_000,
  });
  await expect(page.getByTestId("year-grid")).toHaveCount(0);
}

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("year states: loading, empty and error", async ({ page }, testInfo) => {
      const requests = trackApiRequests(page);
      let held = gate();
      let mode: Mode = "hold";
      await page.route("**/v1/**", async (route) => {
        switch (mode) {
          case "hold": {
            const current = held;
            await current.wait;
            return route.fulfill(json(gridYear));
          }
          case "grid":
            return route.fulfill(json(gridYear));
          case "empty":
            return route.fulfill(json(emptyYear));
          case "internal":
            return route.fulfill(problem("internal", 500));
          case "network":
            return route.abort("internetdisconnected");
          case "bad_gateway":
            return route.fulfill({
              status: 502,
              contentType: "text/html",
              body: "<h1>Bad Gateway</h1>",
            });
        }
      });
      await page.clock.install();

      /** A fresh signed-out load: the in-memory bearer is gone and the request list starts empty. */
      const open = async () => {
        requests.length = 0;
        await page.goto("/");
        await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
      };

      // Loading: shown with the clock paused, so no timer (not even a zero-delay one) is needed.
      await open();
      await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
      await signIn(page, "any-bearer");
      const loading = page.getByTestId("year-loading");
      await expect(loading).toBeVisible();
      await expect(loading).toHaveAttribute("aria-busy", "true");
      await expect(page.getByTestId("year-heading")).toHaveText("Good time to go");
      expect(requests).toHaveLength(1);
      await snap(page, testInfo, "loading", scheme);
      await page.clock.resume();
      held.release();
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expect(loading).toHaveCount(0);
      await expectSettled(requests, 1, page);
      await snap(page, testInfo, "loaded", scheme);

      /** Pauses the clock, so whatever shows next needs no timer to show. */
      const pause = async () => page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);

      // A same-session revisit of the cached /: the placeholder again, never the old grid.
      await navigateInApp(page, INVALID_MONTH_URL);
      await expect(page.getByTestId("route-error")).toHaveAttribute(
        "data-error-kind",
        "invalid_input",
      );
      held = gate();
      await pause();
      await navigateInApp(page, "/");
      await expect(loading).toBeVisible();
      await expect(page.getByTestId("year-grid")).toHaveCount(0);
      await expect.poll(() => requests.length).toBe(2);
      await snap(page, testInfo, "loading-revisit", scheme);
      await page.clock.resume();
      held.release();
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expectSettled(requests, 2, page);

      // Show local on, answered at once; then off again, back to the cached / with the answer
      // held: the placeholder again, never the old grid.
      mode = "grid";
      await page.getByText("Show local", { exact: true }).click();
      await expect(page).toHaveURL(/\/\?local=true$/);
      await expectSettled(requests, 3, page);
      await expect(page.getByTestId("year-grid")).toBeVisible();
      mode = "hold";
      held = gate();
      await pause();
      await page.getByText("Show local", { exact: true }).click();
      await expect(page).toHaveURL(/\/$/);
      await expect(loading).toBeVisible();
      // React keeps the old grid mounted but hidden (display: none) while the placeholder shows.
      await expect(page.getByTestId("year-grid")).toBeHidden();
      await expect.poll(() => requests.length).toBe(4);
      expect(requests[3]?.search).toBe("");
      await snap(page, testInfo, "loading-toggle", scheme);
      await page.clock.resume();
      held.release();
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expectSettled(requests, 4, page);

      // A same-URL reload (/ to / again) with the answer held: the placeholder, never the old grid.
      held = gate();
      await pause();
      await navigateInApp(page, "/");
      await expect(loading).toBeVisible();
      await expect(page.getByTestId("year-grid")).toBeHidden();
      await expect.poll(() => requests.length).toBe(5);
      expect(requests[4]?.search).toBe("");
      await snap(page, testInfo, "loading-same-url", scheme);
      await page.clock.resume();
      held.release();
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expectSettled(requests, 5, page);

      // Empty: a 200 with no destinations.
      mode = "empty";
      await open();
      await signIn(page, "any-bearer");
      const empty = page.getByTestId("year-empty");
      await expect(empty).toHaveText("No destinations on your shortlist yet.");
      await expect(page.getByTestId("year-grid")).toHaveCount(0);
      await expectSettled(requests, 1, page);
      await snap(page, testInfo, "empty", scheme);

      // A 500 problem with a known code.
      mode = "internal";
      await open();
      await signIn(page, "any-bearer");
      await expectError(page, "internal");
      await page.clock.runFor(RETRY_WINDOW_MS);
      await expectSettled(requests, 3, page);
      await snap(page, testInfo, "error-internal", scheme);

      // A network failure: signed out, offline, then sign in; checked while still offline.
      mode = "network";
      await open();
      await page.context().setOffline(true);
      try {
        await signIn(page, "any-bearer");
        await expectError(page, "request_error");
        await page.clock.runFor(RETRY_WINDOW_MS);
        await expectSettled(requests, 3, page);
        expect(requests[0]?.pathname).toBe("/v1/year");
        await snap(page, testInfo, "error-network", scheme);
      } finally {
        await page.context().setOffline(false);
      }

      // A 502 with no problem body.
      mode = "bad_gateway";
      await open();
      await signIn(page, "any-bearer");
      await expectError(page, "request_error");
      await page.clock.runFor(RETRY_WINDOW_MS);
      await expectSettled(requests, 3, page);
      await snap(page, testInfo, "error-bad-gateway", scheme);
    });
  });
}
