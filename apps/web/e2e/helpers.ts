import type { Page, Route } from "@playwright/test";
import { expect } from "@playwright/test";

export const DESTINATION_ID = "0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e3f";
export const MONTH_URL = `/destinations/${DESTINATION_ID}/month?month=2027-02&origin=MNL&cabin=economy`;

/** Every request the page makes to the API, as it happens. */
export function trackApiRequests(page: Page): URL[] {
  const urls: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/v1/")) urls.push(url);
  });
  return urls;
}

export async function signIn(page: Page, token: string): Promise<void> {
  await page.getByLabel("Bearer token").fill(token);
  await page.getByRole("button", { name: "Sign in" }).click();
}

/** Client-side navigation, so the in-memory token survives (a full load would drop it). */
export async function navigateInApp(page: Page, url: string): Promise<void> {
  await page.evaluate((target) => {
    window.history.pushState({}, "", target);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, url);
}

export const monthBody = {
  destinationId: DESTINATION_ID,
  origin: "MNL",
  month: "2027-02",
  cabin: "economy",
  days: [
    {
      date: "2027-02-01",
      preferred: null,
      cheapest: {
        priceMinor: 1234500,
        currency: "PHP",
        nights: 7,
        observedAt: "2027-01-01T00:00:00Z",
      },
    },
  ],
};

export function problem(code: string, status: number) {
  return {
    status,
    contentType: "application/problem+json",
    body: JSON.stringify({ type: "about:blank", title: code, status, code }),
  } satisfies Parameters<Route["fulfill"]>[0];
}

/** The visible account button, in the top bar from 768 px and in the account row below it. */
export function accountButton(page: Page) {
  return page.getByRole("button", { name: "Account and settings", exact: true });
}

/** Opens the account menu and waits until it shows at its full size: its short zoom-in is done. */
export async function openAccountMenu(page: Page): Promise<void> {
  await accountButton(page).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await menu.evaluate((element) =>
    Promise.all(
      (element.closest('[data-slot="dropdown-menu-content"]') ?? element)
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => {})),
    ),
  );
}

/** Picks Light, Dark or Match system in the account menu, and waits until the menu has closed. */
export async function chooseTheme(
  page: Page,
  name: "Light" | "Dark" | "Match system",
): Promise<void> {
  await openAccountMenu(page);
  await page.getByRole("menuitemradio", { name, exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
}

/** Signs out from the account menu, opening it first unless it is open, and waits until it closes. */
export async function signOut(page: Page): Promise<void> {
  if ((await page.getByRole("menu").count()) === 0) await openAccountMenu(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
}
