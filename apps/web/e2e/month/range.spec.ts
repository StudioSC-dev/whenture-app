import { expect, test } from "@playwright/test";
import { MONTH_URL, signIn } from "../helpers.ts";
import { dateButton, dateCell, expectPrompt, pick, SCHEMES, snap, stubMonths } from "./support.ts";

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("range picking shows the dates and nights", async ({ page }, testInfo) => {
      await stubMonths(page);
      await page.goto(MONTH_URL);
      await signIn(page, "any-bearer");
      await expect(page.getByTestId("month-days")).toBeVisible();
      const panel = page.getByTestId("range-panel");
      const summary = panel.getByTestId("range-summary");
      const clear = panel.getByRole("button", { name: "Clear dates" });

      // Nothing picked.
      await expectPrompt(page);
      await expect(clear).toHaveCount(0);
      await snap(page, testInfo, "prompt", scheme);

      // The departure alone: no summary and no totals yet.
      await pick(page, "2027-02-17");
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Wed, Feb 17");
      await expect(panel).toContainText("Pick a return date");
      await expect(summary).toHaveCount(0);
      await expect(panel.getByTestId("flights-total-preferred")).toHaveCount(0);
      await expect(panel.getByTestId("flights-total-cheapest")).toHaveCount(0);
      await snap(page, testInfo, "departure", scheme);

      // The return date completes the range.
      await pick(page, "2027-02-27");
      await expect(summary).toHaveText("Wed, Feb 17 → Sat, Feb 27 · 10 nights");
      await expect(panel.getByTestId("range-departure")).toHaveCount(0);
      await snap(page, testInfo, "range", scheme);

      // Clear dates (a React Aria Button) returns to the prompt.
      await clear.click();
      await expectPrompt(page);
      await expect(clear).toHaveCount(0);
      await snap(page, testInfo, "cleared", scheme);

      // Clearing a half-picked range too.
      await pick(page, "2027-02-05");
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Fri, Feb 5");
      await snap(page, testInfo, "departure-feb-5", scheme);
      await clear.click();
      await expectPrompt(page);
      await snap(page, testInfo, "cleared-departure-feb-5", scheme);
      await pick(page, "2027-02-08");
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Mon, Feb 8");
      await snap(page, testInfo, "departure-feb-8", scheme);
      await clear.click();
      await expectPrompt(page);
      await snap(page, testInfo, "cleared-departure-feb-8", scheme);

      // An earlier second pick is a new departure, not the start of a range; the next pick returns.
      await pick(page, "2027-02-17");
      await pick(page, "2027-02-10");
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Wed, Feb 10");
      await expect(panel).toContainText("Pick a return date");
      await expect(summary).toHaveCount(0);
      await expect(panel.getByTestId("flights-total-preferred")).toHaveCount(0);
      await expect(panel.getByTestId("flights-total-cheapest")).toHaveCount(0);
      await snap(page, testInfo, "reverse-new-departure", scheme);
      await pick(page, "2027-02-20");
      await expect(summary).toHaveText("Wed, Feb 10 → Sat, Feb 20 · 10 nights");
      await snap(page, testInfo, "reverse-range", scheme);
      // From a complete range, the next pick starts over, and an earlier one moves the departure.
      await pick(page, "2027-02-24");
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Wed, Feb 24");
      await expect(summary).toHaveCount(0);
      await snap(page, testInfo, "departure-after-range", scheme);
      await pick(page, "2027-02-03");
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Wed, Feb 3");
      await snap(page, testInfo, "reverse-after-range", scheme);
      await pick(page, "2027-02-13");
      await expect(summary).toHaveText("Wed, Feb 3 → Sat, Feb 13 · 10 nights");
      await expect(panel.getByTestId("flights-total-preferred")).toHaveAttribute(
        "data-state",
        "shown",
      );
      await snap(page, testInfo, "range-after-reverse", scheme);
      await clear.click();
      await expectPrompt(page);

      // Clear dates by keyboard: Tab from the calendar keeps the departure and reaches the button,
      // Enter clears, and focus goes back to the calendar's first date.
      await dateButton(page, "2027-02-15").focus();
      await page.keyboard.press("Enter");
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Mon, Feb 15");
      await page.keyboard.press("Tab");
      await expect(clear).toBeFocused();
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Mon, Feb 15");
      await snap(page, testInfo, "clear-focused-departure", scheme);
      await page.keyboard.press("Enter");
      await expectPrompt(page);
      await expect(clear).toHaveCount(0);
      await expect(dateButton(page, "2027-02-01")).toBeFocused();
      await snap(page, testInfo, "keyboard-cleared-departure", scheme);
      // And a complete range.
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Enter");
      // React Aria has moved focus on to Feb 3 after the departure.
      await expect(dateButton(page, "2027-02-03")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(summary).toHaveText("Tue, Feb 2 → Wed, Feb 3 · 1 night");
      await page.keyboard.press("Tab");
      await expect(clear).toBeFocused();
      await snap(page, testInfo, "clear-focused-range", scheme);
      await page.keyboard.press("Enter");
      await expectPrompt(page);
      await expect(dateButton(page, "2027-02-01")).toBeFocused();
      await snap(page, testInfo, "keyboard-cleared-range", scheme);
      // A press outside the calendar keeps a departure too.
      await pick(page, "2027-02-06");
      await page.getByTestId("month-caption").click();
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Sat, Feb 6");
      await snap(page, testInfo, "departure-after-outside-press", scheme);
      await clear.click();
      await expectPrompt(page);

      // Escape in the calendar cancels a pending departure, by keyboard and after a click.
      await dateButton(page, "2027-02-15").focus();
      await page.keyboard.press("Enter");
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Mon, Feb 15");
      await snap(page, testInfo, "escape-pending-keyboard", scheme);
      await page.keyboard.press("Escape");
      await expectPrompt(page);
      await expect(panel.getByTestId("range-departure")).toHaveCount(0);
      await expect(clear).toHaveCount(0);
      await snap(page, testInfo, "escape-cancelled-keyboard", scheme);
      // The next Enter is a fresh departure, not a return.
      await page.keyboard.press("Enter");
      await expect(panel.getByTestId("range-departure")).toHaveCount(1);
      await expect(summary).toHaveCount(0);
      await snap(page, testInfo, "escape-fresh-departure", scheme);
      await page.keyboard.press("Escape");
      await expectPrompt(page);
      await snap(page, testInfo, "escape-cancelled-again", scheme);
      await pick(page, "2027-02-20");
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Sat, Feb 20");
      await snap(page, testInfo, "escape-pending-pointer", scheme);
      await page.keyboard.press("Escape");
      await expectPrompt(page);
      await snap(page, testInfo, "escape-cancelled-pointer", scheme);
      // A complete range stays on Escape: there is nothing pending to cancel.
      await pick(page, "2027-02-20");
      await pick(page, "2027-02-27");
      await expect(summary).toHaveText("Sat, Feb 20 → Sat, Feb 27 · 7 nights");
      await page.keyboard.press("Escape");
      await expect(summary).toHaveText("Sat, Feb 20 → Sat, Feb 27 · 7 nights");
      await snap(page, testInfo, "escape-keeps-range", scheme);
      await clear.click();
      await expectPrompt(page);

      // Dragging the departure of a complete range to another date is the new range, with totals.
      await pick(page, "2027-02-15");
      await pick(page, "2027-02-25");
      await expect(summary).toHaveText("Mon, Feb 15 → Thu, Feb 25 · 10 nights");
      await snap(page, testInfo, "range-before-drag", scheme);
      await dateCell(page, "2027-02-15").hover();
      await page.mouse.down();
      await dateCell(page, "2027-02-14").hover();
      // Mid-drag the panel keeps the range: the anchored return is not a departure.
      await expect(panel.getByTestId("range-departure")).toHaveCount(0);
      await snap(page, testInfo, "range-mid-drag", scheme);
      await page.mouse.up();
      await expect(summary).toHaveText("Sun, Feb 14 → Thu, Feb 25 · 11 nights");
      await expect(panel.getByTestId("range-departure")).toHaveCount(0);
      for (const [filter, amount] of [
        ["preferred", "₱88,000"],
        ["cheapest", "₱1,960"],
      ] as const) {
        const line = panel.getByTestId(`flights-total-${filter}`);
        await expect(line).toHaveAttribute("data-state", "shown");
        await expect(line.getByTestId("flights-amount")).toHaveText(amount);
        await expect(line).toContainText("Round trip, from a stored 11-night quote");
      }
      await snap(page, testInfo, "range-departure-dragged", scheme);
      await clear.click();
      await expectPrompt(page);

      // The keyboard: arrows move focus, Enter picks.
      await dateButton(page, "2027-02-10").focus();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Enter");
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Thu, Feb 11");
      // React Aria moves keyboard focus one day on after a departure (Feb 12).
      await expect(dateButton(page, "2027-02-12")).toBeFocused();
      await snap(page, testInfo, "keyboard-departure", scheme);
      // An earlier date by keyboard moves the departure.
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowLeft");
      await expect(dateButton(page, "2027-02-09")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(panel.getByTestId("range-departure")).toHaveText("Departing Tue, Feb 9");
      await expect(summary).toHaveCount(0);
      await expect(dateButton(page, "2027-02-09")).toBeFocused();
      await snap(page, testInfo, "keyboard-reverse-departure", scheme);
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowRight");
      await expect(dateButton(page, "2027-02-12")).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowRight");
      await expect(dateButton(page, "2027-02-20")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(summary).toHaveText("Tue, Feb 9 → Sat, Feb 20 · 11 nights");
      await snap(page, testInfo, "keyboard-range", scheme);

      // The same date twice is a zero-night range.
      await clear.click();
      await pick(page, "2027-02-15");
      await pick(page, "2027-02-15");
      await expect(summary).toHaveText("Mon, Feb 15 → Mon, Feb 15 · 0 nights");
      await snap(page, testInfo, "same-date", scheme);
    });
  });
}
