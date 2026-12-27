import { expect, type Page, test } from "@playwright/test";
import { MONTH_URL, signIn } from "../helpers.ts";
import { FEB } from "./fixtures.ts";
import { amounts, panelText, pick, SCHEMES, snap, stubMonths } from "./support.ts";

type Expected =
  | { state: "shown"; label: string; amount: string; note: string }
  | { state: "withheld"; text: string };

/** Picks a range and checks both lines, and that the panel holds only the shown amounts. */
async function expectTotals(
  page: Page,
  [from, to]: [string, string],
  summary: string | RegExp,
  preferred: Expected,
  cheapest: Expected,
): Promise<void> {
  const panel = page.getByTestId("range-panel");
  const clear = panel.getByRole("button", { name: "Clear dates" });
  if ((await clear.count()) > 0) await clear.click();
  await pick(page, from);
  await pick(page, to);
  await expect(panel.getByTestId("range-summary")).toHaveText(summary);
  for (const [filter, expected] of [
    ["preferred", preferred],
    ["cheapest", cheapest],
  ] as const) {
    const line = panel.getByTestId(`flights-total-${filter}`);
    await expect(line).toHaveAttribute("data-state", expected.state);
    if (expected.state === "shown") {
      await expect(line).toHaveText(`${expected.label}${expected.amount}${expected.note}`);
      await expect(line.getByTestId("flights-amount")).toHaveText(expected.amount);
      await expect(line).toContainText(expected.label);
      await expect(line).toContainText(expected.note);
    } else {
      await expect(line).toHaveText(expected.text);
      expect(amounts((await line.textContent()) ?? "")).toEqual([]);
      await expect(line.getByTestId("flights-amount")).toHaveCount(0);
    }
  }
  const shown = [preferred, cheapest].flatMap((e) => (e.state === "shown" ? [e.amount] : []));
  expect(amounts(await panelText(page))).toEqual(shown);
  // No other line: no hotels, no trip total, no premium line.
  const text = (await panelText(page)).toLowerCase();
  for (const phrase of ["hotel", "trip total", "estimated total", "more than"]) {
    expect(text, phrase).not.toContain(phrase);
  }
}

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("flights total appears only for a stored stay length", async ({ page }, testInfo) => {
      await stubMonths(page);
      await page.goto(MONTH_URL);
      await signIn(page, "any-bearer");
      await expect(page.getByTestId("month-days")).toBeVisible();

      // Both quotes are stored for 10 nights from Feb 3: both totals, 2 × the stored price.
      await expectTotals(
        page,
        [FEB.bothTen, "2027-02-13"],
        "Wed, Feb 3 → Sat, Feb 13 · 10 nights",
        {
          state: "shown",
          label: "Flights for 2, preferred",
          amount: "₱91,800",
          note: "Round trip, from a stored 10-night quote",
        },
        {
          state: "shown",
          label: "Flights for 2, cheapest possible",
          amount: "₱62,400",
          note: "Round trip, from a stored 10-night quote",
        },
      );
      await snap(page, testInfo, "both-shown", scheme);

      // Feb 10: preferred is stored for 12 nights, cheapest for 7.
      await expectTotals(
        page,
        [FEB.split, "2027-02-17"],
        "Wed, Feb 10 → Wed, Feb 17 · 7 nights",
        {
          state: "withheld",
          text: "Flights for 2, preferred: no stored quote departs Wed, Feb 10 for 7 nights",
        },
        {
          state: "shown",
          label: "Flights for 2, cheapest possible",
          amount: "₱48,000",
          note: "Round trip, from a stored 7-night quote",
        },
      );
      await snap(page, testInfo, "cheapest-only", scheme);

      await expectTotals(
        page,
        [FEB.split, "2027-02-22"],
        "Wed, Feb 10 → Mon, Feb 22 · 12 nights",
        {
          state: "shown",
          label: "Flights for 2, preferred",
          amount: "₱83,000",
          note: "Round trip, from a stored 12-night quote",
        },
        {
          state: "withheld",
          text: "Flights for 2, cheapest possible: no stored quote departs Wed, Feb 10 for 12 nights",
        },
      );
      await snap(page, testInfo, "preferred-only", scheme);

      await expectTotals(
        page,
        [FEB.split, "2027-02-20"],
        "Wed, Feb 10 → Sat, Feb 20 · 10 nights",
        {
          state: "withheld",
          text: "Flights for 2, preferred: no stored quote departs Wed, Feb 10 for 10 nights",
        },
        {
          state: "withheld",
          text: "Flights for 2, cheapest possible: no stored quote departs Wed, Feb 10 for 10 nights",
        },
      );
      await snap(page, testInfo, "both-withheld", scheme);

      // A departure date absent from the response withholds both.
      await expectTotals(
        page,
        [FEB.absent, "2027-02-19"],
        "Tue, Feb 9 → Fri, Feb 19 · 10 nights",
        {
          state: "withheld",
          text: "Flights for 2, preferred: no stored quote departs Tue, Feb 9 for 10 nights",
        },
        {
          state: "withheld",
          text: "Flights for 2, cheapest possible: no stored quote departs Tue, Feb 9 for 10 nights",
        },
      );
      await snap(page, testInfo, "absent-departure", scheme);
    });

    test("a quote with unknown stay length never produces a range total", async ({
      page,
    }, testInfo) => {
      await stubMonths(page);
      await page.goto(MONTH_URL);
      await signIn(page, "any-bearer");
      await expect(page.getByTestId("month-days")).toBeVisible();

      // Feb 12: both quotes have `nights: null`. Every range from 0 nights to Feb 28 is withheld.
      for (let back = 12; back <= 28; back++) {
        const nights = back - 12;
        const to = `2027-02-${String(back).padStart(2, "0")}`;
        const nightsText = nights === 1 ? "1 night" : `${nights} nights`;
        await expectTotals(
          page,
          [FEB.unknownNights, to],
          new RegExp(`^Fri, Feb 12 → [A-Z][a-z]{2}, Feb ${back} · ${nightsText}$`),
          {
            state: "withheld",
            text: `Flights for 2, preferred: no stored quote departs Fri, Feb 12 for ${nightsText}`,
          },
          {
            state: "withheld",
            text: `Flights for 2, cheapest possible: no stored quote departs Fri, Feb 12 for ${nightsText}`,
          },
        );
        await snap(page, testInfo, `unknown-nights-${nights}`, scheme);
      }
    });
  });
}
