import { expect, test } from "@playwright/test";
import { MONTH_URL, signIn } from "../helpers.ts";
import { FEB, februaryNoDays, februaryNoQuotes } from "./fixtures.ts";
import { dateButton, lines, SCHEMES, snap, stubMonths } from "./support.ts";

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("missing prices and unknown stay lengths show as missing", async ({ page }, testInfo) => {
      await stubMonths(page);
      await page.goto(MONTH_URL);
      await signIn(page, "any-bearer");
      await expect(page.getByTestId("month-days")).toBeVisible();
      await expect(page.getByTestId("month-empty")).toHaveCount(0);

      // Only a cheapest quote: "No price" in bold, and the cheapest price on the grey line only.
      const cheapestOnly = lines(page, FEB.cheapestOnly);
      await expect(cheapestOnly.bold).toHaveText("No price");
      await expect(cheapestOnly.grey).toHaveText("₱24.5K 10n");
      await expect(cheapestOnly.bold).not.toContainText("₱");

      // Only a preferred quote: "No price" on the grey line.
      const preferredOnly = lines(page, FEB.preferredOnly);
      await expect(preferredOnly.bold).toHaveText("₱40K 8n");
      await expect(preferredOnly.grey).toHaveText("No price");

      // A date absent from `days`: "No price" on both lines.
      const absent = lines(page, FEB.absent);
      await expect(absent.bold).toHaveText("No price");
      await expect(absent.grey).toHaveText("No price");

      // `nights: null` shows `?n`.
      const unknown = lines(page, FEB.unknownNights);
      await expect(unknown.bold).toHaveText("₱39K ?n");
      await expect(unknown.grey).toHaveText("₱25K ?n");
      await snap(page, testInfo, "missing", scheme);

      // The focusable date carries both quotes in words, missing prices and unknown stays included.
      const described: [string, string, string][] = [
        [
          FEB.bothTen,
          "Wednesday, February 3, 2027",
          "Preferred ₱45,900 per traveler, 10 nights. Cheapest possible ₱31,200 per traveler, 10 nights. Price tier: typical.",
        ],
        [
          FEB.cheapestOnly,
          "Friday, February 5, 2027",
          "Preferred: no price. Cheapest possible ₱24,500 per traveler, 10 nights.",
        ],
        [
          FEB.preferredOnly,
          "Saturday, February 6, 2027",
          "Preferred ₱40,000 per traveler, 8 nights. Cheapest possible: no price. Price tier: cheaper.",
        ],
        [
          FEB.absent,
          "Tuesday, February 9, 2027",
          "Preferred: no price. Cheapest possible: no price.",
        ],
        [
          FEB.unknownNights,
          "Friday, February 12, 2027",
          "Preferred ₱39,000 per traveler, stay length unknown. Cheapest possible ₱25,000 per traveler, stay length unknown. Price tier: cheaper.",
        ],
      ];
      for (const [date, name, description] of described) {
        const button = dateButton(page, date);
        await expect(button).toHaveAttribute("role", "button");
        await expect(button).toHaveAccessibleName(new RegExp(name));
        await expect(button).toHaveAccessibleDescription(description);
      }
      // Still described once a range is picked (React Aria rewrites its own description then).
      await dateButton(page, FEB.bothTen).click();
      await dateButton(page, "2027-02-13").click();
      await expect(dateButton(page, FEB.bothTen)).toHaveAccessibleDescription(
        /Preferred ₱45,900 per traveler, 10 nights\. Cheapest possible ₱31,200/,
      );
      await expect(dateButton(page, FEB.absent)).toHaveAccessibleDescription(
        /Preferred: no price\. Cheapest possible: no price\./,
      );
      await snap(page, testInfo, "described-range", scheme);

      // A month with every date present and no quote: the note above a full calendar.
      for (const [state, body, count] of [
        ["no-quotes", februaryNoQuotes, "28"],
        ["no-days", februaryNoDays, "0"],
      ] as const) {
        await page.unrouteAll();
        await stubMonths(page, { "2027-02": body });
        await page.goto(MONTH_URL);
        await signIn(page, "any-bearer");
        const note = page.getByTestId("month-empty");
        await expect(note).toHaveText("No stored prices for this month yet.");
        const calendar = page.getByTestId("month-days");
        await expect(calendar).toBeVisible();
        await expect(calendar).toHaveAttribute("data-day-count", count);
        await expect(calendar.locator("[data-date]")).toHaveCount(28);
        const noteBox = await note.boundingBox();
        const calendarBox = await calendar.boundingBox();
        if (!noteBox || !calendarBox) throw new Error("note or calendar has no box");
        expect(noteBox.y + noteBox.height).toBeLessThanOrEqual(calendarBox.y);
        for (const line of await calendar.locator("[data-line]").allTextContents()) {
          expect(line).toBe("No price");
        }
        await snap(page, testInfo, `empty-${state}`, scheme);
      }
    });
  });
}
