import { expect, test } from "@playwright/test";
import { MONTH_URL, signIn } from "../helpers.ts";
import { FEB, february, februaryLongAmounts, LONG_AMOUNTS } from "./fixtures.ts";
import { dateButton, dateCell, lines, SCHEMES, snap, stubMonths } from "./support.ts";

const LEFT_OUT = [
  "pinned only",
  "early estimate",
  "trip total",
  "hotels",
  "estimated total",
  "plan this trip",
];

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("calendar shows preferred over cheapest with stay lengths", async ({ page }, testInfo) => {
      await stubMonths(page);
      await page.goto(MONTH_URL);
      await signIn(page, "any-bearer");
      const calendar = page.getByTestId("month-days");
      await expect(calendar).toBeVisible();

      // The weekday header starts on Sunday; February 1, 2027 sits in the Monday column.
      const weekdays = page.getByTestId("month-weekday");
      expect(await weekdays.allTextContents()).toEqual([
        "Sun",
        "Mon",
        "Tue",
        "Wed",
        "Thu",
        "Fri",
        "Sat",
      ]);
      const column = await dateCell(page, "2027-02-01").evaluate(
        (element) => element.closest("td")?.cellIndex ?? -1,
      );
      expect(column).toBe(1);
      const dates = calendar.locator("[data-date]");
      await expect(dates).toHaveCount(28);
      expect(
        await dates.evaluateAll((all) => all.map((el) => el.getAttribute("data-date"))),
      ).toEqual(Array.from({ length: 28 }, (_, i) => `2027-02-${String(i + 1).padStart(2, "0")}`));
      await expect(calendar).toHaveAttribute("data-day-count", String(february.days.length));
      await expect(calendar).toHaveAttribute("data-day-count", "27");

      // Option D: bold preferred over grey cheapest, each with its own stay length.
      const expected: [string, string, string][] = [
        [FEB.bothTen, "₱45.9K 10n", "₱31.2K 10n"],
        [FEB.split, "₱41.5K 12n", "₱24K 7n"],
        [FEB.roundsUp, "₱46K 10n", "₱29K 10n"],
        [FEB.underThousand, "₱44K 11n", "₱980 11n"],
      ];
      for (const [date, bold, grey] of expected) {
        const line = lines(page, date);
        await expect(dateCell(page, date)).toContainText(String(Number(date.slice(8))));
        await expect(line.bold).toHaveText(bold);
        await expect(line.grey).toHaveText(grey);
        await expect(line.bold).toHaveCSS("font-weight", "700");
      }

      // Legend and caption.
      expect(await page.getByTestId("legend-item").allTextContents()).toEqual([
        "Cheaper",
        "Typical",
        "Pricier",
        "Bold: preferred · grey: cheapest possible",
        "10n: stay length in nights · ?n: unknown",
      ]);
      await expect(page.getByTestId("month-caption")).toHaveText(
        "Each date: round-trip price per traveler, departing that day, for the stay length shown.",
      );

      // Left out: no pinned filter, no estimate label, no hotels or trip totals, no banner.
      const body = ((await page.locator("body").textContent()) ?? "").toLowerCase();
      for (const phrase of LEFT_OUT) expect(body, phrase).not.toContain(phrase);
      for (const phrase of LEFT_OUT) {
        await expect(page.getByText(new RegExp(phrase, "i"))).toHaveCount(0);
      }
      await expect(page.getByText(/why this month|good time to go/i)).toHaveCount(0);
      await expect(page.getByTestId("month-banner")).toHaveCount(0);
      await snap(page, testInfo, "calendar", scheme);

      // Keyboard at the first date: moving before it stays in February.
      await dateCell(page, "2027-02-01").click();
      await page.getByRole("button", { name: "Clear dates" }).click();
      await dateButton(page, "2027-02-01").focus();
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowUp");
      await expect(dateButton(page, "2027-02-01")).toBeFocused();
      await page.keyboard.press("Enter");
      // React Aria moves focus one day on after a departure; ArrowLeft goes back to Feb 1.
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowLeft");
      await expect(dateButton(page, "2027-02-01")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("range-summary")).toHaveText(
        "Mon, Feb 1 → Mon, Feb 1 · 0 nights",
      );
      await snap(page, testInfo, "keyboard-first-date", scheme);

      // And at the last date: moving past it stays in February.
      await page.getByRole("button", { name: "Clear dates" }).click();
      await dateButton(page, "2027-02-28").focus();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowDown");
      await expect(dateButton(page, "2027-02-28")).toBeFocused();
      await page.keyboard.press("Enter");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowDown");
      await expect(dateButton(page, "2027-02-28")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("range-summary")).toHaveText(
        "Sun, Feb 28 → Sun, Feb 28 · 0 nights",
      );
      await expect(calendar.locator("[data-date]")).toHaveCount(28);
      await snap(page, testInfo, "keyboard-last-date", scheme);
      await page.getByRole("button", { name: "Clear dates" }).click();

      // A phone: no horizontal page scroll, and the range panel below the calendar.
      await page.setViewportSize({ width: 390, height: 844 });
      const scroll = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.clientWidth);
      const calendarBox = await page.getByTestId("month-calendar").boundingBox();
      const panelBox = await page.getByTestId("range-panel").boundingBox();
      if (!calendarBox || !panelBox) throw new Error("calendar or panel has no box");
      expect(panelBox.y).toBeGreaterThanOrEqual(calendarBox.y + calendarBox.height);
      await snap(page, testInfo, "phone", scheme);

      // The longest amounts a safe integer allows wrap inside their date on a phone, in full.
      await page.unrouteAll();
      await stubMonths(page, { "2027-02": februaryLongAmounts });
      await page.goto(MONTH_URL);
      await signIn(page, "any-bearer");
      const long = lines(page, LONG_AMOUNTS.date);
      await expect(long.bold).toHaveText(LONG_AMOUNTS.preferred);
      await expect(long.grey).toHaveText(LONG_AMOUNTS.cheapest);
      const fit = await dateCell(page, LONG_AMOUNTS.date).evaluate((root) => {
        const box = root.getBoundingClientRect();
        const cell = root.closest("td")?.getBoundingClientRect();
        const inside = (rect: DOMRect, outer: DOMRect) =>
          rect.left >= outer.left - 0.5 &&
          rect.right <= outer.right + 0.5 &&
          rect.top >= outer.top - 0.5 &&
          rect.bottom <= outer.bottom + 0.5;
        // Every line box of every price line, not just the element's outer box.
        const lineBoxes = [...root.querySelectorAll("[data-line]")].flatMap((line) => {
          const range = document.createRange();
          range.selectNodeContents(line);
          return [...range.getClientRects()];
        });
        return {
          clipped: root.scrollWidth > root.clientWidth || root.scrollHeight > root.clientHeight,
          linesInside: lineBoxes.length > 0 && lineBoxes.every((rect) => inside(rect, box)),
          rootInsideCell: cell !== undefined && inside(box, cell),
          wrapped: lineBoxes.length > 2,
        };
      });
      expect(fit).toEqual({
        clipped: false,
        linesInside: true,
        rootInsideCell: true,
        wrapped: true,
      });
      const wide = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(wide.scrollWidth).toBeLessThanOrEqual(wide.clientWidth);
      await snap(page, testInfo, "phone-long-amounts", scheme);
    });
  });
}
