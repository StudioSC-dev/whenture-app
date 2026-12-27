import { expect, test } from "@playwright/test";
import { signIn } from "../helpers.ts";
import { gridYear, TOKYO, TOKYO_ID } from "./fixtures.ts";
import { json, SCHEMES, snap } from "./support.ts";

/** Exact accessible names from AC3, with the cell's month. */
const CASES = [
  ["a scored cell", "Tokyo, April 2027: Good time to go", TOKYO.good],
  ["an early estimate", "Tokyo, December 2026: Good time to go, early estimate", TOKYO.earlyScored],
  ["a null score", "Tokyo, March 2027: No estimate yet", TOKYO.nullScore],
  ["a missing month", "Tokyo, January 2027: No estimate yet", TOKYO.missing],
] as const;

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("year cells link to their month", async ({ page }, testInfo) => {
      await page.route("**/v1/**", (route) => route.fulfill(json(gridYear)));
      await page.goto("/");
      await signIn(page, "any-bearer");
      const grid = page.getByTestId("year-grid");
      await expect(grid).toBeVisible();

      // One link per grid cell: every cell is a link.
      const cells = grid.getByTestId("year-cell");
      await expect(cells).toHaveCount(24);
      await expect(grid.getByRole("link")).toHaveCount(24);
      expect(await cells.evaluateAll((all) => all.every((c) => c.tagName === "A"))).toBe(true);

      for (const [, name, month] of CASES) {
        const link = page.getByRole("link", { name, exact: true });
        await expect(link).toHaveCount(1);
        await expect(link).toHaveAttribute("data-month", month);
        const href = await link.getAttribute("href");
        const url = new URL(href ?? "", "http://localhost");
        expect(url.pathname).toBe(`/destinations/${TOKYO_ID}/month`);
        expect([...url.searchParams].sort()).toEqual(
          [
            ["cabin", "economy"],
            ["month", month],
            ["origin", "MNL"],
          ].sort(),
        );
      }

      // Keyboard focus shows on a cell link.
      await page.getByRole("link", { name: CASES[0][1], exact: true }).focus();
      await snap(page, testInfo, "links", scheme);
    });
  });
}
