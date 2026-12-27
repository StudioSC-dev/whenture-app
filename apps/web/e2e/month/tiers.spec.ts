import { expect, test } from "@playwright/test";
import { MONTH_URL, signIn } from "../helpers.ts";
import { FEB, februaryMixedCurrencies } from "./fixtures.ts";
import { dateCell, SCHEMES, snap, stubMonths, tokenColour } from "./support.ts";

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("calendar colours dates by price tier", async ({ page }, testInfo) => {
      await stubMonths(page);
      await page.goto(MONTH_URL);
      await signIn(page, "any-bearer");
      await expect(page.getByTestId("month-days")).toBeVisible();

      const cases = [
        [FEB.cheaper, "cheaper", "goodTintAlt", "good"],
        [FEB.typical, "typical", "warnTint", "warn"],
        [FEB.pricier, "pricier", "badTint", "bad"],
        [FEB.untiered, "none", "surfaceMuted", null],
      ] as const;
      for (const [date, tier, fill, text] of cases) {
        const cell = dateCell(page, date);
        await expect(cell).toHaveAttribute("data-tier", tier);
        await expect(cell).toHaveCSS("background-color", tokenColour(fill, scheme));
        if (text !== null) await expect(cell).toHaveCSS("color", tokenColour(text, scheme));
      }
      // The exact boundaries: 4,000,000 is still cheaper and 5,000,000 still typical.
      await expect(dateCell(page, FEB.preferredOnly)).toHaveAttribute("data-tier", "cheaper");
      await expect(dateCell(page, "2027-02-07")).toHaveAttribute("data-tier", "typical");
      // Absent dates and dates with only a cheapest quote are untiered.
      await expect(dateCell(page, FEB.absent)).toHaveAttribute("data-tier", "none");
      await snap(page, testInfo, "tiers", scheme);

      // Preferred quotes in two currencies: every date is untiered.
      await page.unrouteAll();
      await stubMonths(page, { "2027-02": februaryMixedCurrencies });
      await page.goto(MONTH_URL);
      await signIn(page, "any-bearer");
      await expect(page.getByTestId("month-days")).toBeVisible();
      const tiers = await page
        .locator("[data-date]")
        .evaluateAll((all) => all.map((el) => el.getAttribute("data-tier")));
      expect(tiers).toHaveLength(28);
      expect(new Set(tiers)).toEqual(new Set(["none"]));
      await expect(dateCell(page, "2027-02-04")).toHaveCSS(
        "background-color",
        tokenColour("surfaceMuted", scheme),
      );
      await snap(page, testInfo, "tiers-mixed-currencies", scheme);
    });
  });
}
