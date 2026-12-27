import { expect, type Page, type Request } from "@playwright/test";

export interface Traveler {
  subject: string;
  name: string;
  email: string;
  userId: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run these scenarios through test/cloud`);
  return value;
}

export const cloud = {
  appUrl: () => required("CLOUD_APP_URL"),
  devAppUrl: () => required("CLOUD_DEV_APP_URL"),
  issuerUrl: () => required("CLOUD_ISSUER_URL"),
  clientId: () => required("CLOUD_CLIENT_ID"),
  /** The name of somebody with an account at the issuer and none here. */
  stranger: () => required("CLOUD_STRANGER"),
  travelers: (): Traveler[] => JSON.parse(required("CLOUD_TRAVELERS")) as Traveler[],
};

/** The traveler at `index`, in the order the test database was filled. */
export function traveler(index: 0 | 1): Traveler {
  const found = cloud.travelers()[index];
  if (!found) throw new Error(`no traveler ${index}`);
  return found;
}

/** Every request the page makes to the API, as it happens, except the sign-in routes. */
export function trackApiRequests(page: Page): Request[] {
  const requests: Request[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/v1") && !path.startsWith("/v1/auth/")) requests.push(request);
  });
  return requests;
}

/** The issuer's authorization endpoint. */
export function isAuthorize(url: URL): boolean {
  return url.origin === cloud.issuerUrl() && url.pathname === "/authorize";
}

/** Starts sign-in from the app's sign-in screen; resolves on the issuer's page. */
export async function startSignIn(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Continue to sign-in" }).click();
  await page.waitForURL((url) => isAuthorize(url));
}

/** Picks the traveler on the issuer's page; resolves once the app is at `expectedUrl`. */
export async function approveAs(
  page: Page,
  who: Pick<Traveler, "name">,
  expectedUrl = "/",
): Promise<void> {
  await page.getByRole("button", { name: `Sign in as ${who.name}` }).click();
  await page.waitForURL(new URL(expectedUrl, cloud.appUrl()).href);
}

/** The whole sign-in, from the app's sign-in screen to the empty trip screen. */
export async function signInAs(page: Page, traveler: Traveler): Promise<void> {
  await startSignIn(page);
  await approveAs(page, traveler);
  await expect(page.getByText("No trips yet")).toBeVisible();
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
