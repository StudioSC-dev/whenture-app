import { expect, type Locator, type Page, type Route } from "@playwright/test";
import type { MonthResponse } from "@whenture/contracts";
import { problem } from "../helpers.ts";
import { yearBody } from "../year/fixtures.ts";
import { february, march } from "./fixtures.ts";

export { json, SCHEMES, type Scheme, snap, tokenColour } from "../year/support.ts";

const ok = (body: unknown) =>
  ({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(body),
  }) satisfies Parameters<Route["fulfill"]>[0];

/**
 * Answers `/v1/destinations/{id}/month` with the fixture for the requested month (February or March
 * by default) and `/v1/year` with the W2 year fixture. Anything else is a 404 problem.
 */
export async function stubMonths(
  page: Page,
  months: Record<string, MonthResponse> = { "2027-02": february, "2027-03": march },
): Promise<void> {
  await page.route("**/v1/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/v1/year") return route.fulfill(ok(yearBody));
    const body = months[url.searchParams.get("month") ?? ""];
    return route.fulfill(body ? ok(body) : problem("not_found", 404));
  });
}

/** Month requests only, from a list of tracked API requests. */
export function monthRequests(urls: URL[]): URL[] {
  return urls.filter((url) => /^\/v1\/destinations\/[^/]+\/month$/.test(url.pathname));
}

/** A date's content root. */
export function dateCell(page: Page, date: string): Locator {
  return page.locator(`[data-date="${date}"]`);
}

/** A date's calendar button (React Aria's cell), the element that takes focus. */
export function dateButton(page: Page, date: string): Locator {
  return dateCell(page, date).locator("xpath=..");
}

/** The bold (preferred) and grey (cheapest) lines of a date. */
export function lines(page: Page, date: string): { bold: Locator; grey: Locator } {
  const cell = dateCell(page, date);
  return {
    bold: cell.locator('[data-line="preferred"]'),
    grey: cell.locator('[data-line="cheapest"]'),
  };
}

/** Clicks a date (its calendar button). */
export async function pick(page: Page, date: string): Promise<void> {
  await dateCell(page, date).click();
}

/** Every currency amount in a text: `₱91,800`, `¥45,900`, `₱12,345.67`. */
export function amounts(text: string): string[] {
  return text.match(/[₱¥$€£]\s?\d[\d,]*(?:\.\d+)?K?/g) ?? [];
}

/** The panel's text, with whitespace collapsed. */
export async function panelText(page: Page): Promise<string> {
  const text = (await page.getByTestId("range-panel").textContent()) ?? "";
  return text.replace(/\s+/g, " ").trim();
}

/** The panel shows the prompt and nothing else of a range. */
export async function expectPrompt(page: Page): Promise<void> {
  const panel = page.getByTestId("range-panel");
  await expect(panel.getByTestId("range-prompt")).toHaveText("Pick a departure date");
  await expect(panel.getByTestId("range-summary")).toHaveCount(0);
  await expect(panel.getByTestId("flights-total-preferred")).toHaveCount(0);
  await expect(panel.getByTestId("flights-total-cheapest")).toHaveCount(0);
}
