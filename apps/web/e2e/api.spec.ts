import { expect, test } from "@playwright/test";
import { MonthResponse } from "@whenture/contracts";
import { signIn } from "./helpers.ts";

const bearer = process.env.E2E_BEARER;

function nextMonth(now = new Date()): string {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}`;
}

test.describe("ci web job builds and runs the end to end suite", () => {
  test("through vite preview, the built API answers a month request with a seeded mock price", async ({
    page,
    request,
  }) => {
    if (!bearer)
      throw new Error("E2E_BEARER is not set: run pnpm --filter @whenture/web e2e:local");

    const year = await request.get("/v1/year", { headers: { Authorization: `Bearer ${bearer}` } });
    expect(year.status()).toBe(200);
    const { destinations } = (await year.json()) as {
      destinations: { id: string; name: string }[];
    };
    const destination = destinations.find((d) => d.name === "Tokyo") ?? destinations[0];
    if (!destination) throw new Error("the seeded API returned no destinations");

    const month = nextMonth();
    await page.goto(
      `/destinations/${destination.id}/month?month=${month}&origin=MNL&cabin=economy`,
    );
    const monthResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === `/v1/destinations/${destination.id}/month`,
    );
    await signIn(page, bearer);
    const response = await monthResponse;
    expect(response.status()).toBe(200);
    const body = MonthResponse.parse(await response.json());
    const quotes = body.days
      .flatMap((day) => [day.preferred, day.cheapest])
      .filter((q) => q !== null);
    expect(quotes.length).toBeGreaterThan(0);
    for (const quote of quotes) {
      expect(Number.isSafeInteger(quote.priceMinor)).toBe(true);
      expect(quote.priceMinor).toBeGreaterThan(0);
    }
    await expect(page.getByRole("heading", { level: 1 })).toHaveAttribute("data-month", month);
    await expect(page.getByTestId("month-days")).toBeVisible();
  });
});
