import { expect, type Locator, type Page, test } from "@playwright/test";
import { signIn } from "../helpers.ts";
import { gridYear, HONG_KONG_EARLY, MONTHS, TOKYO } from "./fixtures.ts";
import { json, rowNames, SCHEMES, snap, tokenColour } from "./support.ts";

const HEADERS = [
  "NOV",
  "DEC",
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
];

/** `from` sits in the fourth column, so "this month" is not simply the first one. */
const TODAY = MONTHS[3] ?? "";
const year = { ...gridYear, from: TODAY };

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const SCORE_TEXT = {
  good: "Good time to go",
  ok: "Okay, mixed",
  avoid: "Avoid: crowds or price",
} as const;

type FixtureCell = (typeof gridYear)["destinations"][number]["months"][number];

/** The accessible name the fixture cell (or its absence) must have, worked out here. */
function expectedLabel(name: string, month: string, cell: FixtureCell | undefined): string {
  const long = `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
  const text = cell?.score ? SCORE_TEXT[cell.score] : "No estimate yet";
  return `${name}, ${long}: ${text}${cell?.earlyEstimate ? ", early estimate" : ""}`;
}

function row(page: Page, name: string): Locator {
  return page
    .getByTestId("year-row")
    .filter({ has: page.getByRole("rowheader", { name, exact: true }) });
}

function cellOf(page: Page, name: string, month: string): Locator {
  return row(page, name).locator(`[data-testid="year-cell"][data-month="${month}"]`);
}

async function style(locator: Locator) {
  return locator.evaluate((element) => {
    const computed = getComputedStyle(element);
    return {
      background: computed.backgroundColor,
      borderStyle: computed.borderTopStyle,
      borderColor: computed.borderTopColor,
      color: computed.color,
    };
  });
}

/** The horizontal centre of an element. */
async function centre(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  if (!box) throw new Error("no bounding box");
  return box.x + box.width / 2;
}

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("year grid shows twelve scored months per destination", async ({ page }, testInfo) => {
      await page.route("**/v1/**", (route) => route.fulfill(json(year)));
      await page.goto("/");
      await signIn(page, "any-bearer");
      await expect(page.getByTestId("year-grid")).toBeVisible();

      // Rows in response order, labelled with the destination name.
      expect(await rowNames(page)).toEqual(["Tokyo", "Hong Kong"]);

      // Twelve column headers in the response's order, three-letter upper-case months.
      const headers = page.getByTestId("year-month-header");
      await expect(headers).toHaveText(HEADERS);
      expect(
        await headers.evaluateAll((all) => all.map((h) => h.getAttribute("data-month"))),
      ).toEqual(MONTHS);

      // The `from` column (the fourth here) is this month, in the today token.
      const current = page.locator('[data-testid="year-month-header"][aria-current="date"]');
      await expect(current).toHaveCount(1);
      await expect(current).toHaveAttribute("data-month", TODAY);
      await expect(current).toHaveText("FEB");
      expect((await style(current)).color).toBe(tokenColour("today", scheme));
      const first = page.locator(`[data-testid="year-month-header"][data-month="${MONTHS[0]}"]`);
      expect((await style(first)).color).not.toBe(tokenColour("today", scheme));

      // Every row has exactly 12 cells, each under the header for its month.
      for (const name of ["Tokyo", "Hong Kong"]) {
        const cells = row(page, name).getByTestId("year-cell");
        await expect(cells).toHaveCount(12);
        expect(
          await cells.evaluateAll((all) => all.map((c) => c.getAttribute("data-month"))),
        ).toEqual(MONTHS);
        for (const month of MONTHS) {
          const header = page.locator(`[data-testid="year-month-header"][data-month="${month}"]`);
          const headerBox = await header.boundingBox();
          if (!headerBox) throw new Error("no header box");
          const x = await centre(cellOf(page, name, month));
          expect(x).toBeGreaterThan(headerBox.x);
          expect(x).toBeLessThan(headerBox.x + headerBox.width);
        }
      }

      // Every fixture cell, under its header, has the accessible name and score its data gives.
      for (const destination of year.destinations) {
        for (const month of MONTHS) {
          const fixture = destination.months.find((c) => c.month === month);
          const cell = cellOf(page, destination.name, month);
          await expect(cell).toHaveAccessibleName(expectedLabel(destination.name, month, fixture));
          await expect(cell).toHaveAttribute("data-score", fixture?.score ?? "none");
        }
      }

      // The missing month (placed before scored months) is "No estimate yet" under its header.
      const missing = cellOf(page, "Tokyo", TOKYO.missing);
      await expect(missing).toHaveAttribute("aria-label", "Tokyo, January 2027: No estimate yet");
      const missingHeader = page.locator(
        `[data-testid="year-month-header"][data-month="${TOKYO.missing}"]`,
      );
      expect(Math.abs((await centre(missing)) - (await centre(missingHeader)))).toBeLessThan(2);

      // The early-estimate marker sits exactly on the fixture's early cells, and is visible.
      const early = async (name: string) =>
        row(page, name)
          .getByTestId("year-cell")
          .filter({ has: page.getByTestId("early-estimate-marker") })
          .evaluateAll((all) => all.map((c) => c.getAttribute("data-month")));
      expect(await early("Tokyo")).toEqual([...TOKYO.early].sort());
      expect(await early("Hong Kong")).toEqual(HONG_KONG_EARLY);
      for (const marker of await page.getByTestId("early-estimate-marker").all()) {
        await expect(marker).toBeVisible();
      }

      // Score fills come from the tokens of the running scheme.
      expect((await style(cellOf(page, "Tokyo", TOKYO.good))).background).toBe(
        tokenColour("goodSolid", scheme),
      );
      expect((await style(cellOf(page, "Tokyo", TOKYO.ok))).background).toBe(
        tokenColour("warnSolid", scheme),
      );
      expect((await style(cellOf(page, "Tokyo", TOKYO.avoid))).background).toBe(
        tokenColour("badSolid", scheme),
      );
      for (const month of [TOKYO.nullScore, TOKYO.missing]) {
        expect(await style(cellOf(page, "Tokyo", month))).toMatchObject({
          background: tokenColour("surfaceMuted", scheme),
          borderStyle: "dashed",
          borderColor: tokenColour("borderDashed", scheme),
        });
      }

      // The legend and the Today label.
      const legend = page.getByTestId("year-legend");
      for (const text of [
        "Good time to go",
        "Okay, mixed",
        "Avoid: crowds or price",
        "No estimate yet",
      ]) {
        await expect(legend.getByText(text, { exact: true })).toBeVisible();
      }
      await expect(page.getByTestId("legend-early-estimate")).toHaveText(
        "Early estimate: little price history yet",
      );
      await expect(page.getByTestId("year-today")).toHaveText("Today: Feb");
      await snap(page, testInfo, "grid", scheme);
    });
  });
}
