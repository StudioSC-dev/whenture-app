import { expect, type Page, test } from "@playwright/test";
import { YearResponse } from "@whenture/contracts";
import { signIn, trackApiRequests } from "../helpers.ts";
import { expectSettled, rowNames, SCHEMES, snap } from "./support.ts";

const bearer = process.env.E2E_BEARER;

function requireBearer(): string {
  if (!bearer) throw new Error("E2E_BEARER is not set: run pnpm --filter @whenture/web e2e:local");
  return bearer;
}

const SCORED =
  /^(.+), [A-Z][a-z]+ \d{4}: (Good time to go|Okay, mixed|Avoid: crowds or price), early estimate$/;

/** Every row has 12 cells, each with a scored accessible name and one visible early-estimate marker. */
async function expectAllScoredAndEarly(page: Page, names: string[]) {
  const rows = page.getByTestId("year-row");
  await expect(rows).toHaveCount(names.length);
  for (const [index, name] of names.entries()) {
    const cells = rows.nth(index).getByTestId("year-cell");
    await expect(cells).toHaveCount(12);
    const labels = await cells.evaluateAll((all) => all.map((c) => c.getAttribute("aria-label")));
    for (const label of labels) {
      expect(label).toMatch(SCORED);
      expect(label).not.toContain("No estimate yet");
      expect(label?.startsWith(`${name}, `)).toBe(true);
    }
    // Exactly one marker inside each cell, and it is visible.
    const markers = await cells.evaluateAll((all) =>
      all.map((c) => {
        const found = c.querySelectorAll('[data-testid="early-estimate-marker"]');
        return { count: found.length, visible: found[0]?.checkVisibility() ?? false };
      }),
    );
    expect(markers).toEqual(Array.from({ length: 12 }, () => ({ count: 1, visible: true })));
  }
}

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("year view against the seeded api", async ({ page }, testInfo) => {
      await page.goto("/");
      await signIn(page, requireBearer());
      await expect(page.getByTestId("year-grid")).toBeVisible();
      expect(await rowNames(page)).toEqual(["Hong Kong", "Melbourne", "Tokyo"]);
      await expectAllScoredAndEarly(page, ["Hong Kong", "Melbourne", "Tokyo"]);
      await snap(page, testInfo, "seeded", scheme);

      await page.getByText("Show local", { exact: true }).click();
      await expect(page).toHaveURL(/\/\?local=true$/);
      const withLocal = ["Coron", "Hong Kong", "Melbourne", "Siargao", "Tokyo"];
      await expect.poll(() => rowNames(page)).toEqual(withLocal);
      await expectAllScoredAndEarly(page, withLocal);
      await snap(page, testInfo, "seeded-local", scheme);
    });
  });
}

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("year to month journey", async ({ page }, testInfo) => {
      const requests = trackApiRequests(page);
      await page.goto("/");
      const yearResponse = page.waitForResponse((r) => new URL(r.url()).pathname === "/v1/year");
      await signIn(page, requireBearer());
      const year = YearResponse.parse(await (await yearResponse).json());
      const tokyo = year.destinations.find((d) => d.name === "Tokyo");
      if (!tokyo) throw new Error("the seeded API returned no Tokyo");
      await expect(page.getByTestId("year-grid")).toBeVisible();

      // The second column's month, read from the grid.
      const month = await page.getByTestId("year-month-header").nth(1).getAttribute("data-month");
      if (!month) throw new Error("no month on the second column");
      expect(month).toMatch(/^\d{4}-\d{2}$/);
      await snap(page, testInfo, "journey-year", scheme);

      const monthResponse = page.waitForResponse(
        (r) => new URL(r.url()).pathname === `/v1/destinations/${tokyo.id}/month`,
      );
      const link = page
        .getByTestId("year-row")
        .filter({ has: page.getByRole("rowheader", { name: "Tokyo", exact: true }) })
        .getByRole("link", { name: /^Tokyo, / })
        .and(page.locator(`[data-month="${month}"]`));
      await expect(link).toHaveCount(1);
      await link.click();

      await expect(page).toHaveURL((url) => url.pathname === `/destinations/${tokyo.id}/month`);
      const url = new URL(page.url());
      expect([...url.searchParams].sort()).toEqual(
        [
          ["cabin", "economy"],
          ["month", month],
          ["origin", "MNL"],
        ].sort(),
      );
      expect((await monthResponse).status()).toBe(200);
      await expect(page.getByTestId("month-heading")).toBeVisible();
      await expect(page.getByRole("heading", { name: "Sign in" })).toHaveCount(0);

      await expectSettled(requests, 2, page);
      const [first, second] = requests;
      expect(first?.pathname).toBe("/v1/year");
      expect(second?.pathname).toBe(`/v1/destinations/${tokyo.id}/month`);
      expect([...(second?.searchParams ?? [])].sort()).toEqual(
        [
          ["cabin", "economy"],
          ["month", month],
          ["origin", "MNL"],
        ].sort(),
      );
      await snap(page, testInfo, "journey-month", scheme);
    });
  });
}
