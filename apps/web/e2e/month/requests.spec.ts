import { expect, type Page, test } from "@playwright/test";
import { Temporal } from "temporal-polyfill";
import { DESTINATION_ID, MONTH_URL, problem, signIn, trackApiRequests } from "../helpers.ts";
import { boundaryMonths, FEB } from "./fixtures.ts";
import { expectPrompt, lines, monthRequests, pick, SCHEMES, snap, stubMonths } from "./support.ts";

/** Waits until the month request count settles at `count` and stays there. */
async function expectMonthRequests(page: Page, urls: URL[], count: number): Promise<void> {
  await expect.poll(() => monthRequests(urls).length).toBe(count);
  await page.waitForTimeout(400);
  expect(monthRequests(urls)).toHaveLength(count);
}

function query(url: URL | undefined): Record<string, string> {
  return Object.fromEntries(url?.searchParams ?? []);
}

/** The month link's target, read from its href. */
async function linkTarget(page: Page, name: string): Promise<URL> {
  const href = await page.getByRole("link", { name, exact: true }).getAttribute("href");
  if (href === null) throw new Error(`${name} has no href`);
  return new URL(href, "http://localhost");
}

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("month screen renders from one month request", async ({ page }, testInfo) => {
      const requests = trackApiRequests(page);
      await stubMonths(page);
      await page.goto(MONTH_URL);
      await signIn(page, "any-bearer");

      // The heading, its hooks and the trip line, from exactly one request.
      const heading = page.getByRole("heading", { level: 1 });
      await expect(heading).toHaveText("February 2027");
      await expect(heading).toHaveAttribute("data-testid", "month-heading");
      await expect(heading).toHaveAttribute("data-destination-id", DESTINATION_ID);
      await expect(heading).toHaveAttribute("data-month", "2027-02");
      await expect(page.getByTestId("month-trip")).toHaveText("From MNL · Economy · 2 travelers");
      await expect(lines(page, FEB.bothTen).bold).toHaveText("₱45.9K 10n");
      await expectMonthRequests(page, requests, 1);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.pathname).toBe(`/v1/destinations/${DESTINATION_ID}/month`);
      expect(query(requests[0])).toEqual({ month: "2027-02", origin: "MNL", cabin: "economy" });

      // Both month links keep the destination, the origin and the cabin.
      const monthPath = `/destinations/${DESTINATION_ID}/month`;
      for (const [name, month] of [
        ["Previous month", "2027-01"],
        ["Next month", "2027-03"],
      ] as const) {
        const target = await linkTarget(page, name);
        expect(target.pathname).toBe(monthPath);
        expect(query(target)).toEqual({ month, origin: "MNL", cabin: "economy" });
      }
      expect((await linkTarget(page, "Year view")).pathname).toBe("/");
      await snap(page, testInfo, "loaded", scheme);

      // Picking and clearing a range makes no request.
      await pick(page, "2027-02-03");
      await pick(page, "2027-02-13");
      await expect(page.getByTestId("range-summary")).toHaveText(
        "Wed, Feb 3 → Sat, Feb 13 · 10 nights",
      );
      await snap(page, testInfo, "range-picked", scheme);
      await page.getByRole("button", { name: "Clear dates" }).click();
      await expectPrompt(page);
      await expectMonthRequests(page, requests, 1);
      await snap(page, testInfo, "range-cleared", scheme);

      // A complete range, then Next month: one new request, the March screen, the reset panel.
      await pick(page, "2027-02-03");
      await pick(page, "2027-02-13");
      await expect(page.getByTestId("range-summary")).toHaveText(
        "Wed, Feb 3 → Sat, Feb 13 · 10 nights",
      );
      await snap(page, testInfo, "range-before-next-month", scheme);
      await page.getByRole("link", { name: "Next month", exact: true }).click();
      await expect(page).toHaveURL(
        (url) =>
          url.pathname === monthPath &&
          url.searchParams.get("month") === "2027-03" &&
          url.searchParams.get("origin") === "MNL" &&
          url.searchParams.get("cabin") === "economy",
      );
      await expectMonthRequests(page, requests, 2);
      expect(monthRequests(requests)[1]?.pathname).toBe(`/v1${monthPath}`);
      expect(query(monthRequests(requests)[1])).toEqual({
        month: "2027-03",
        origin: "MNL",
        cabin: "economy",
      });
      await expect(heading).toHaveText("March 2027");
      await expect(heading).toHaveAttribute("data-month", "2027-03");
      await expect(heading).toHaveAttribute("data-destination-id", DESTINATION_ID);
      await expect(page.getByTestId("month-days")).toHaveAttribute("data-day-count", "31");
      await expect(lines(page, "2027-03-01").bold).toHaveText("₱31K 10n");
      await expect(lines(page, "2027-03-01").grey).toHaveText("₱20.5K 10n");
      await expectPrompt(page);
      await snap(page, testInfo, "next-month", scheme);

      // Previous month: back to February with one new request.
      await page.getByRole("link", { name: "Previous month", exact: true }).click();
      await expect(page).toHaveURL(
        (url) =>
          url.pathname === monthPath &&
          url.searchParams.get("month") === "2027-02" &&
          url.searchParams.get("origin") === "MNL" &&
          url.searchParams.get("cabin") === "economy",
      );
      await expectMonthRequests(page, requests, 3);
      expect(query(monthRequests(requests)[2])).toEqual({
        month: "2027-02",
        origin: "MNL",
        cabin: "economy",
      });
      await expect(heading).toHaveText("February 2027");
      await expect(heading).toHaveAttribute("data-month", "2027-02");
      await expect(lines(page, FEB.bothTen).bold).toHaveText("₱45.9K 10n");
      await expectPrompt(page);
      await snap(page, testInfo, "previous-month", scheme);

      // Year view: client-side, still signed in, and no month request.
      await page.getByRole("link", { name: "Year view", exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname === "/");
      await expect(page.getByTestId("year-heading")).toBeVisible();
      await expect(page.getByRole("heading", { name: "Sign in" })).toHaveCount(0);
      await expectMonthRequests(page, requests, 3);
      await snap(page, testInfo, "year-view", scheme);
    });
  });
}

type ErrorCase = {
  state: string;
  url: string;
  kind: string;
  /** The visible message, as W2's RouteError writes it. */
  message: string;
  answer: Parameters<Page["route"]>[1];
  requests: number;
};

const INVALID_MONTH = `/destinations/${DESTINATION_ID}/month?month=2027-13&origin=MNL&cabin=economy`;

const ERROR_CASES: ErrorCase[] = [
  {
    state: "invalid-input",
    url: INVALID_MONTH,
    kind: "invalid_input",
    message: "These inputs are not valid: month.",
    answer: (route) => route.abort(),
    requests: 0,
  },
  {
    state: "not-found",
    url: MONTH_URL,
    kind: "not_found",
    message: "Nothing was found for this destination and month.",
    answer: (route) => route.fulfill(problem("not_found", 404)),
    requests: 1,
  },
  {
    state: "invalid-request",
    url: MONTH_URL,
    kind: "invalid_request",
    message: "The API rejected the request.",
    answer: (route) => route.fulfill(problem("invalid_request", 400)),
    requests: 1,
  },
  {
    state: "internal",
    url: MONTH_URL,
    kind: "internal",
    message: "The API hit an internal error.",
    answer: (route) => route.fulfill(problem("internal", 500)),
    requests: 3,
  },
  {
    state: "unknown-user",
    url: MONTH_URL,
    kind: "unknown_user",
    message: "This token belongs to no user.",
    answer: (route) => route.fulfill(problem("unknown_user", 403)),
    requests: 1,
  },
  {
    state: "network",
    url: MONTH_URL,
    kind: "request_error",
    message: "The request failed.",
    answer: (route) => route.abort("connectionrefused"),
    requests: 3,
  },
  {
    state: "bad-gateway",
    url: MONTH_URL,
    kind: "request_error",
    message: "The request failed.",
    answer: (route) =>
      route.fulfill({ status: 502, contentType: "text/html", body: "<h1>Bad Gateway</h1>" }),
    requests: 3,
  },
];

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("month route preserves W2 session and error behavior", async ({ page }, testInfo) => {
      const requests = trackApiRequests(page);
      let answer: ErrorCase["answer"] = (route) => route.abort();
      await page.route("**/v1/**", (route, request) => answer(route, request));

      // Unauthenticated entry: the sign-in screen, no month screen and no request.
      await page.goto(MONTH_URL);
      await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
      await expect(page.getByTestId("month-heading")).toHaveCount(0);
      await expect(page.getByTestId("month-days")).toHaveCount(0);
      await page.waitForTimeout(400);
      expect(requests).toHaveLength(0);
      await snap(page, testInfo, "signed-out", scheme);

      // A 401 answer signs the session out again.
      answer = (route) => route.fulfill(problem("unauthenticated", 401));
      await signIn(page, "expired-bearer");
      await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
      await expect(page.getByTestId("month-days")).toHaveCount(0);
      await expectMonthRequests(page, requests, 1);
      await snap(page, testInfo, "unauthenticated", scheme);

      // Each W2 typed error state renders as before, under the month heading where one loads.
      for (const errorCase of ERROR_CASES) {
        requests.length = 0;
        answer = errorCase.answer;
        await page.goto(errorCase.url);
        await signIn(page, "any-bearer");
        const error = page.getByTestId("route-error");
        // A 5xx or network failure is tried three times (waits of 1 s and 3 s) before it shows.
        const wait = errorCase.requests === 3 ? { timeout: 10_000 } : {};
        await expect(error).toHaveAttribute("data-error-kind", errorCase.kind, wait);
        await expect(error).toHaveAttribute("role", "alert");
        await expect(error).toHaveText(`Something went wrong${errorCase.message}`);
        await expect(error.getByText(errorCase.message, { exact: true })).toBeVisible();
        await expect(page.getByTestId("month-days")).toHaveCount(0);
        await expect(page.getByTestId("range-panel")).toHaveCount(0);
        if (errorCase.requests > 0) {
          const heading = page.getByTestId("month-heading");
          await expect(heading).toHaveText("February 2027");
          await expect(heading).toHaveAttribute("data-destination-id", DESTINATION_ID);
          await expect(heading).toHaveAttribute("data-month", "2027-02");
        }
        await expectMonthRequests(page, requests, errorCase.requests);
        await snap(page, testInfo, `error-${errorCase.state}`, scheme);
      }
    });
  });
}

const boundaryUrl = (month: string) =>
  `/destinations/${DESTINATION_ID}/month?month=${month}&origin=MNL&cabin=economy`;

/** Every rendered date of the month, in order, and the weekday column of its first date. */
async function renderedDates(page: Page): Promise<{ dates: string[]; firstColumn: number }> {
  const dates = page.getByTestId("month-days").locator("[data-date]");
  return {
    dates: await dates.evaluateAll((all) => all.map((el) => el.getAttribute("data-date") ?? "")),
    firstColumn: await dates.first().evaluate((el) => el.closest("td")?.cellIndex ?? -1),
  };
}

/** The ISO dates of a month, and the Sunday-first column of its first date, from Temporal. */
function expectedDates(month: string): { dates: string[]; firstColumn: number } {
  const ym = Temporal.PlainYearMonth.from(month);
  return {
    dates: Array.from({ length: ym.daysInMonth }, (_, i) =>
      ym.toPlainDate({ day: i + 1 }).toString(),
    ),
    firstColumn: ym.toPlainDate({ day: 1 }).dayOfWeek % 7,
  };
}

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("month links stop at the first and last supported months", async ({ page }, testInfo) => {
      const requests = trackApiRequests(page);
      await stubMonths(page, boundaryMonths);
      const monthPath = `/destinations/${DESTINATION_ID}/month`;
      const heading = page.getByTestId("month-heading");
      const panel = page.getByTestId("range-panel");

      for (const ends of [
        {
          month: "0001-01",
          title: "January 1",
          stop: "Previous month",
          go: "Next month",
          goMonth: "0001-02",
          goTitle: "February 1",
          range: ["0001-02-01", "0001-02-11", "Thu, Feb 1 → Sun, Feb 11 · 10 nights"],
        },
        {
          month: "9999-12",
          title: "December 9999",
          stop: "Next month",
          go: "Previous month",
          goMonth: "9999-11",
          goTitle: "November 9999",
          range: ["9999-11-20", "9999-11-30", "Sat, Nov 20 → Tue, Nov 30 · 10 nights"],
        },
      ] as const) {
        requests.length = 0;
        await page.goto(boundaryUrl(ends.month));
        await signIn(page, "any-bearer");
        await expect(heading).toHaveText(ends.title);
        await expect(heading).toHaveAttribute("data-month", ends.month);
        await expect(page.getByTestId("month-days")).toBeVisible();
        expect(await renderedDates(page)).toEqual(expectedDates(ends.month));
        await expectMonthRequests(page, requests, 1);

        // Past the boundary: a disabled link with no target.
        const stop = page.getByRole("link", { name: ends.stop, exact: true });
        await expect(stop).toHaveAttribute("aria-disabled", "true");
        await expect(stop).not.toHaveAttribute("href", /.*/);
        await snap(page, testInfo, `boundary-${ends.month}`, scheme);

        // Pressing the disabled link goes nowhere and requests nothing.
        await stop.click({ force: true });
        await expect(page).toHaveURL((url) => url.searchParams.get("month") === ends.month);
        await expect(heading).toHaveAttribute("data-month", ends.month);
        await expectMonthRequests(page, requests, 1);

        // The other way opens the next month in, with its own dates, weekdays and a range.
        const target = await linkTarget(page, ends.go);
        expect(target.pathname).toBe(monthPath);
        expect(query(target)).toEqual({ month: ends.goMonth, origin: "MNL", cabin: "economy" });
        // By keyboard: the followed link stays mounted and keeps focus in the new month.
        const go = page.getByRole("link", { name: ends.go, exact: true });
        await go.focus();
        await page.keyboard.press("Enter");
        await expect(heading).toHaveAttribute("data-month", ends.goMonth);
        await expect(heading).toHaveText(ends.goTitle);
        await expect(go).toBeFocused();
        await expectMonthRequests(page, requests, 2);
        expect(await renderedDates(page)).toEqual(expectedDates(ends.goMonth));
        await snap(page, testInfo, `boundary-${ends.goMonth}-opened`, scheme);
        const [from, to, summary] = ends.range;
        await pick(page, from);
        await pick(page, to);
        await expect(panel.getByTestId("range-summary")).toHaveText(summary);
        await snap(page, testInfo, `boundary-${ends.goMonth}`, scheme);

        // Back to the boundary by keyboard: the link followed is now disabled, so focus moves to
        // the heading, and the range is gone.
        const back = page.getByRole("link", { name: ends.stop, exact: true });
        await back.focus();
        await page.keyboard.press("Enter");
        await expect(heading).toHaveAttribute("data-month", ends.month);
        await expect(back).toHaveAttribute("aria-disabled", "true");
        await expect(heading).toBeFocused();
        await expectPrompt(page);
        await expectMonthRequests(page, requests, 3);
        await snap(page, testInfo, `boundary-${ends.month}-focus-heading`, scheme);
      }

      // Year 0 is a valid route month, by URL only: no calendar, an explicit note, no range panel.
      for (const [month, title, next] of [
        ["0000-02", "February 0", null],
        ["0000-12", "December 0", "0001-01"],
      ] as const) {
        requests.length = 0;
        await page.goto(boundaryUrl(month));
        await signIn(page, "any-bearer");
        await expect(heading).toHaveText(title);
        await expect(heading).toHaveAttribute("data-month", month);
        await expect(page.getByTestId("month-unsupported")).toHaveText(
          "The calendar covers the years 1 to 9999. Pick a later month.",
        );
        await expect(page.getByTestId("month-days")).toHaveCount(0);
        await expect(page.locator("[data-date]")).toHaveCount(0);
        await expect(panel).toHaveCount(0);
        await expect(
          page.getByRole("link", { name: "Previous month", exact: true }),
        ).toHaveAttribute("aria-disabled", "true");
        const nextLink = page.getByRole("link", { name: "Next month", exact: true });
        if (next === null) {
          await expect(nextLink).toHaveAttribute("aria-disabled", "true");
        } else {
          expect(query(await linkTarget(page, "Next month"))).toEqual({
            month: next,
            origin: "MNL",
            cabin: "economy",
          });
        }
        await expectMonthRequests(page, requests, 1);
        await snap(page, testInfo, `unsupported-${month}`, scheme);
      }
    });
  });
}
