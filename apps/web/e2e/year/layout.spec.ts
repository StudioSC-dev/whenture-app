import { expect, test } from "@playwright/test";
import { signIn } from "../helpers.ts";
import { gridYear } from "./fixtures.ts";
import { json, SCHEMES, snap } from "./support.ts";

const LEFT_OUT = ["Ask Whenture", "Your trips", "Trip prep", "Itinerary"];

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("year view leaves out trips and fits a phone", async ({ page }, testInfo) => {
      await page.route("**/v1/**", (route) => route.fulfill(json(gridYear)));
      await page.goto("/");
      await signIn(page, "any-bearer");
      await expect(page.getByTestId("year-grid")).toBeVisible();

      const text = await page.locator("body").textContent();
      for (const phrase of LEFT_OUT) {
        await expect(page.getByText(phrase)).toHaveCount(0);
        expect(text).not.toContain(phrase);
      }
      await snap(page, testInfo, "desktop", scheme);

      // A phone: no horizontal page scroll; the grid scrolls inside its own container.
      await page.setViewportSize({ width: 390, height: 844 });
      const page_ = () =>
        page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          scrollX: window.scrollX,
        }));
      const before = await page_();
      expect(before.scrollWidth).toBeLessThanOrEqual(before.clientWidth);

      const container = page.getByTestId("year-grid-scroll");
      const overflow = await container.evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
      expect(overflow.scrollWidth).toBeGreaterThan(overflow.clientWidth);
      const last = page.getByTestId("year-month-header").last();
      await expect(last).not.toBeInViewport();
      await snap(page, testInfo, "phone", scheme);

      await container.evaluate((element) => {
        element.scrollLeft = element.scrollWidth;
      });
      await expect(last).toBeInViewport();
      const after = await page_();
      expect(after.scrollX).toBe(0);
      expect(after.scrollWidth).toBeLessThanOrEqual(after.clientWidth);
      await snap(page, testInfo, "phone-scrolled", scheme);
    });
  });
}
