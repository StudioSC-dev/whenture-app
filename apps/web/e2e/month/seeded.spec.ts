import { expect, test } from "@playwright/test";
import { MonthResponse } from "@whenture/contracts";
import { Temporal } from "temporal-polyfill";
import { formatCompact, formatFull } from "../../src/routes/month/money.ts";
import { signIn } from "../helpers.ts";
import { lines, pick, SCHEMES, snap } from "./support.ts";

const bearer = process.env.E2E_BEARER;

function requireBearer(): string {
  if (!bearer) throw new Error("E2E_BEARER is not set: run pnpm --filter @whenture/web e2e:local");
  return bearer;
}

/** Next month in UTC, as `api.spec.ts` computes it. */
function nextMonth(): string {
  return Temporal.Now.plainDateISO("UTC").toPlainYearMonth().add({ months: 1 }).toString();
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Wed, Feb 17`. */
function shortDate(date: Temporal.PlainDate): string {
  return `${WEEKDAYS[date.dayOfWeek - 1]}, ${MONTHS[date.month - 1]} ${date.day}`;
}

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("month view against the seeded api", async ({ page, request }, testInfo) => {
      const token = requireBearer();
      const year = await request.get("/v1/year", { headers: { Authorization: `Bearer ${token}` } });
      expect(year.status()).toBe(200);
      const { destinations } = (await year.json()) as {
        destinations: { id: string; name: string }[];
      };
      const tokyo = destinations.find((d) => d.name === "Tokyo");
      if (!tokyo) throw new Error("the seeded API returned no Tokyo");

      const month = nextMonth();
      await page.goto(`/destinations/${tokyo.id}/month?month=${month}&origin=MNL&cabin=economy`);
      const monthResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === `/v1/destinations/${tokyo.id}/month`,
      );
      await signIn(page, token);
      const response = await monthResponse;
      expect(response.status()).toBe(200);
      const body = MonthResponse.parse(await response.json());
      expect(body.month).toBe(month);

      const heading = page.getByTestId("month-heading");
      await expect(heading).toHaveAttribute("data-destination-id", tokyo.id);
      await expect(heading).toHaveAttribute("data-month", month);
      await expect(page.getByTestId("month-trip")).toHaveText("From MNL · Economy · 2 travelers");
      await expect(page.getByTestId("month-days")).toHaveAttribute(
        "data-day-count",
        String(body.days.length),
      );

      // The mock seed stores cheapest quotes only, 10 nights for Tokyo, in PHP.
      const priced = body.days.filter((day) => day.preferred !== null || day.cheapest !== null);
      expect(priced.length).toBeGreaterThan(0);
      for (const day of priced) {
        expect(day.preferred).toBeNull();
        const cheapest = day.cheapest;
        if (cheapest === null) throw new Error(`${day.date} has no cheapest quote`);
        expect(cheapest.nights).toBe(10);
        const line = lines(page, day.date);
        await expect(line.bold).toHaveText("No price");
        await expect(line.grey).toHaveText(
          `${formatCompact(cheapest.priceMinor, cheapest.currency)} 10n`,
        );
        await expect(page.locator(`[data-date="${day.date}"]`)).toHaveAttribute(
          "data-tier",
          "none",
        );
      }
      await snap(page, testInfo, "seeded", scheme);

      // The 1st to the 11th: 10 nights, the stored cheapest stay length.
      const first = Temporal.PlainYearMonth.from(month).toPlainDate({ day: 1 });
      const firstDay = body.days.find((day) => day.date === first.toString());
      const firstCheapest = firstDay?.cheapest;
      if (!firstCheapest) throw new Error("the seeded month has no cheapest quote on the 1st");
      const expected = formatFull(2 * firstCheapest.priceMinor, firstCheapest.currency);
      const panel = page.getByTestId("range-panel");
      await pick(page, first.toString());
      await pick(page, first.add({ days: 10 }).toString());
      await expect(panel.getByTestId("range-summary")).toHaveText(
        `${shortDate(first)} → ${shortDate(first.add({ days: 10 }))} · 10 nights`,
      );
      const cheapestLine = panel.getByTestId("flights-total-cheapest");
      await expect(cheapestLine).toHaveAttribute("data-state", "shown");
      await expect(cheapestLine.getByTestId("flights-amount")).toHaveText(expected);
      await expect(cheapestLine).toHaveText(
        `Flights for 2, cheapest possible${expected}Round trip, from a stored 10-night quote`,
      );
      const preferredLine = panel.getByTestId("flights-total-preferred");
      await expect(preferredLine).toHaveAttribute("data-state", "withheld");
      await expect(preferredLine).toHaveText(
        `Flights for 2, preferred: no stored quote departs ${shortDate(first)} for 10 nights`,
      );
      await snap(page, testInfo, "seeded-ten-nights", scheme);

      // The 1st to the 8th: 7 nights, no stored quote for that stay length.
      await panel.getByRole("button", { name: "Clear dates" }).click();
      await pick(page, first.toString());
      await pick(page, first.add({ days: 7 }).toString());
      await expect(panel.getByTestId("range-summary")).toHaveText(
        `${shortDate(first)} → ${shortDate(first.add({ days: 7 }))} · 7 nights`,
      );
      await expect(preferredLine).toHaveAttribute("data-state", "withheld");
      await expect(cheapestLine).toHaveAttribute("data-state", "withheld");
      await expect(cheapestLine).toHaveText(
        `Flights for 2, cheapest possible: no stored quote departs ${shortDate(first)} for 7 nights`,
      );
      await expect(panel.getByTestId("flights-amount")).toHaveCount(0);
      await snap(page, testInfo, "seeded-seven-nights", scheme);
    });
  });
}
