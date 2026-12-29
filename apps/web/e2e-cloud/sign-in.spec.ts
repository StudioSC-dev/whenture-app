import {
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type Request,
  test,
} from "@playwright/test";
import {
  accountButton,
  approveAs,
  cloud,
  isAuthorize,
  openAccountMenu,
  signInAs,
  signOut as signOutFromMenu,
  startSignIn,
  traveler,
} from "./helpers.ts";

/*
 * AC6 and AC10: the installed app's sign-in with the built web app, the real API and a test issuer
 * on another site (`localhost`, the app being on `127.0.0.1`), with the service worker in control
 * as it is for an app on the home screen.
 */

test.use({ serviceWorkers: "allow" });

const PAGE = "/some/page?x=1#part";

const signInButton = (page: Page) => page.getByRole("button", { name: "Continue to sign-in" });
const signOutButton = (page: Page) => page.getByRole("menuitem", { name: "Sign out" });

/** Opens `path` with the service worker in control, as every visit after the first is. */
async function openInstalled(page: Page, path: string) {
  await page.goto("/");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const shell = await page.goto(path);
  expect(shell?.fromServiceWorker()).toBe(true);
}

/** Every request of every page in this browser profile, as it happens. */
function track(context: BrowserContext): Request[] {
  const requests: Request[] = [];
  context.on("request", (request) => requests.push(request));
  return requests;
}

/** How many requests the issuer has had, from a browser or from the API. */
async function issuerRequests(page: Page): Promise<number> {
  const res = await page.request.get(`${cloud.issuerUrl()}/test/requests`);
  return ((await res.json()) as { requests: number }).requests;
}

const storage = (page: Page) =>
  page.evaluate(() => [window.sessionStorage.length, window.localStorage.length]);

/** Like every control of the trip screens: at least 44 px high, for a thumb. */
async function expectThumbSized(button: Locator): Promise<void> {
  expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
}

test.describe("installed app sign-in", () => {
  test("stays in one window, comes back to the exact page, and is still signed in later", async ({
    page,
    context,
  }) => {
    const popups: Page[] = [];
    page.on("popup", (popup) => popups.push(popup));
    const requests = track(context);
    await openInstalled(page, PAGE);
    await expect(signInButton(page)).toBeVisible();

    const authorize = page.waitForRequest((request) => isAuthorize(new URL(request.url())));
    await startSignIn(page);
    const request = await authorize;
    expect(request.isNavigationRequest()).toBe(true);
    expect(request.frame()).toBe(page.mainFrame());
    await approveAs(page, traveler(0), PAGE);
    await expect(accountButton(page)).toBeVisible();
    await expect(page.getByTestId("not-found")).toBeVisible();
    expect(page.url()).toBe(`${cloud.appUrl()}${PAGE}`);
    expect(popups).toEqual([]);
    expect(context.pages()).toEqual([page]);

    await page.reload();
    await expect(accountButton(page)).toBeVisible();
    expect(page.url()).toBe(`${cloud.appUrl()}${PAGE}`);

    // The browser's part: no code exchange, no token anywhere it could be read or sent from.
    const token = requests.filter((r) => new URL(r.url()).pathname === "/token");
    expect(token).toEqual([]);
    const ours = requests.filter((r) => new URL(r.url()).origin === cloud.appUrl());
    expect(ours.some((r) => new URL(r.url()).pathname === "/v1/me")).toBe(true);
    for (const sent of ours) {
      expect((await sent.allHeaders()).authorization, sent.url()).toBeUndefined();
    }
    expect(await storage(page)).toEqual([0, 0]);
    expect(await page.evaluate(() => document.cookie)).toBe("");

    // Closed and opened again in the same profile: our own session is enough.
    const before = await issuerRequests(page);
    await page.close();
    const reopened = await context.newPage();
    await reopened.goto("/");
    await expect(reopened.getByTestId("trips-empty")).toHaveAttribute(
      "data-user-id",
      traveler(0).userId,
    );
    expect(await issuerRequests(reopened)).toBe(before);
  });

  test("Sign out ends the session with the Origin the browser adds", async ({ page }) => {
    await openInstalled(page, "/");
    await expectThumbSized(signInButton(page));
    await signInAs(page, traveler(0));
    await openAccountMenu(page);
    await expectThumbSized(signOutButton(page));
    const signOut = page.waitForRequest((r) => new URL(r.url()).pathname === "/v1/auth/sign-out");
    await signOutButton(page).click();
    const request = await signOut;
    expect((await request.allHeaders()).origin).toBe(cloud.appUrl());
    expect((await request.response())?.status()).toBe(204);
    await expect(signInButton(page)).toBeVisible();
    await page.reload();
    await expect(signInButton(page)).toBeVisible();
    await expect(page.getByTestId("sign-in-error")).toHaveCount(0);
  });

  test("a sign-out whose answer is lost says so; trying again shows the sign-in screen", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openInstalled(page, "/");
    await signInAs(page, traveler(0));
    const newTrip = page.getByRole("link", { name: "New trip" });
    const place = await newTrip.boundingBox();
    // The server deletes the session and the page never hears of it.
    let lost = 0;
    await page.route("**/v1/auth/sign-out", async (route) => {
      if (lost++ > 0) return route.fallback();
      expect((await route.fetch()).status()).toBe(204);
      await route.abort("connectionreset");
    });
    await signOutFromMenu(page);
    await expect(page.getByRole("alert")).toHaveText("Sign-out couldn't be confirmed. Try again.");
    await expect(page.getByText("No trips yet")).toBeVisible();
    // The message covers and moves nothing on a phone.
    expect(await newTrip.boundingBox()).toEqual(place);
    await newTrip.click({ trial: true, timeout: 5_000 });
    await signOutFromMenu(page);
    await expect(signInButton(page)).toBeVisible();
    expect(lost).toBe(2);
  });

  test("the manifest is standalone and its scope is the whole origin", async ({ page }) => {
    await page.goto("/");
    const href = await page.locator('link[rel="manifest"]').getAttribute("href");
    const url = new URL(href ?? "", page.url());
    const manifest = (await (await page.request.get(url.href)).json()) as {
      display?: string;
      start_url?: string;
      scope?: string;
    };
    expect(manifest.display).toBe("standalone");
    const start = new URL(manifest.start_url ?? "", url);
    // With no scope a browser takes the folder of the start URL.
    const scope = manifest.scope === undefined ? new URL(".", start) : new URL(manifest.scope, url);
    expect(scope.href).toBe(`${cloud.appUrl()}/`);
  });

  test.describe("a failed sign-in", () => {
    const failures: [string, RegExp, (page: Page) => Promise<void>][] = [
      [
        "a tampered state",
        /took too long or was already used/,
        async (page) => {
          const form = page.locator("form", { hasText: `Sign in as ${traveler(0).name}` });
          const state = form.locator('input[name="state"]');
          await expect(state).toHaveCount(1);
          await state.evaluate((input: HTMLInputElement) => {
            input.value = "tampered";
          });
          await form.getByRole("button").click();
        },
      ],
      [
        "a cancelled sign-in",
        /was cancelled/,
        (page) => page.getByRole("button", { name: "Cancel" }).click(),
      ],
      [
        "an unknown account",
        /isn't one of the travelers/,
        (page) => page.getByRole("button", { name: `Sign in as ${cloud.stranger()}` }).click(),
      ],
    ];
    for (const [name, message, fail] of failures) {
      test(`${name} shows its message on a clean URL, and the next sign-in works`, async ({
        page,
      }) => {
        await openInstalled(page, PAGE);
        await startSignIn(page);
        await fail(page);
        const error = page.getByTestId("sign-in-error");
        await expect(error).toHaveText(message);
        await expect(error).toHaveAttribute("role", "alert");
        await expect(accountButton(page)).toHaveCount(0);
        expect(page.url()).toBe(`${cloud.appUrl()}${PAGE}`);

        await startSignIn(page);
        await approveAs(page, traveler(0), PAGE);
        await expect(accountButton(page)).toBeVisible();
        await expect(error).toHaveCount(0);
      });
    }

    test("sign_in_error means nothing to a traveler who is signed in", async ({ page }) => {
      await openInstalled(page, "/");
      await signInAs(page, traveler(0));
      await page.goto("/?sign_in_error=failed");
      await expect(page.getByText("No trips yet")).toBeVisible();
      expect(page.url()).toBe(`${cloud.appUrl()}/`);
      await signOutFromMenu(page);
      await expect(signInButton(page)).toBeVisible();
      await expect(page.getByTestId("sign-in-error")).toHaveCount(0);
    });
  });
});

test.describe("only a real answer changes the screen", () => {
  const trips = (page: Page) => page.getByTestId("trips-empty");

  /**
   * Brings `page` back to the front and waits for its own `/v1/me` answer. Headless Chromium never
   * hides a page, so the two visibility changes a phone makes are made here.
   */
  async function returnToFront(page: Page): Promise<number> {
    const answer = page.waitForResponse((res) => new URL(res.url()).pathname === "/v1/me");
    await page.evaluate(() => {
      for (const state of ["hidden", "visible"]) {
        Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      }
    });
    const res = await answer;
    await res.finished();
    return res.status();
  }

  test("back at the front: the same traveler, another one, and nobody", async ({
    page,
    context,
  }) => {
    await openInstalled(page, "/");
    await signInAs(page, traveler(0));
    await trips(page).evaluate((section) => {
      const field = document.createElement("input");
      field.setAttribute("aria-label", "draft");
      section.append(field);
    });
    const draft = page.getByLabel("draft");
    await draft.fill("half a thought");
    expect(await returnToFront(page)).toBe(200);
    await expect(trips(page)).toHaveAttribute("data-user-id", traveler(0).userId);
    await expect(draft).toHaveValue("half a thought");

    const second = await context.newPage();
    await second.goto("/v1/auth/sign-in");
    await approveAs(second, traveler(1));
    await expect(trips(second)).toHaveAttribute("data-user-id", traveler(1).userId);
    expect(await returnToFront(page)).toBe(200);
    await expect(trips(page)).toHaveAttribute("data-user-id", traveler(1).userId);
    await expect(draft).toHaveCount(0);

    await signOutFromMenu(second);
    await expect(signInButton(second)).toBeVisible();
    expect(await returnToFront(page)).toBe(401);
    await expect(signInButton(page)).toBeVisible();
    await expect(trips(page)).toHaveCount(0);
  });

  /** Everything on `page` somebody could read: its text and what its fields hold. */
  const readable = (page: Page) =>
    page.evaluate(() => {
      const fields = [...document.querySelectorAll<HTMLInputElement>("input, textarea, select")];
      return [document.body.textContent, ...fields.map((field) => field.value)].join("\n");
    });

  /** Signs in on `page`, opens New trip and types a title and two cities. */
  async function typeNewTrip(page: Page): Promise<void> {
    await openInstalled(page, "/");
    await signInAs(page, traveler(0));
    await page.getByRole("link", { name: "New trip" }).click();
    await page.getByLabel("Title").fill("Surprise for her birthday");
    await page.getByLabel("City", { exact: true }).fill("Kanazawa");
    await page.getByRole("button", { name: "Add city" }).click();
    await page.getByRole("textbox", { name: "City 2" }).fill("Matsumoto");
  }
  const typed = ["Surprise for her birthday", "Kanazawa", "Matsumoto"];

  /** Signs `who` in from another tab of the same browser, which replaces the session cookie. */
  async function signInElsewhere(context: BrowserContext, who: 0 | 1): Promise<void> {
    const tab = await context.newPage();
    await tab.goto("/v1/auth/sign-in");
    await approveAs(tab, traveler(who));
    await expect(trips(tab)).toHaveAttribute("data-user-id", traveler(who).userId);
    await tab.close();
  }

  test("another traveler finds an open form empty, with nothing the first one typed", async ({
    page,
    context,
  }) => {
    await typeNewTrip(page);
    await signInElsewhere(context, 1);
    // Until this tab hears of it, the form is still the first traveler's.
    for (const text of typed) expect(await readable(page)).toContain(text);

    expect(await returnToFront(page)).toBe(200);
    await expect(page.getByLabel("Title")).toHaveValue("");
    await expect(page.getByLabel("City", { exact: true })).toHaveValue("");
    await expect(page.getByRole("textbox", { name: /^City/ })).toHaveCount(1);
    expect(new URL(page.url()).pathname).toBe("/trips/new");
    for (const text of typed) expect(await readable(page)).not.toContain(text);
  });

  test("the same traveler's open form stays through a new cookie and a lost answer", async ({
    page,
    context,
  }) => {
    await typeNewTrip(page);
    const title = await page.getByLabel("Title").elementHandle();
    const stays = async () => {
      // Time for a remount that must not come.
      await page.waitForTimeout(200);
      for (const text of typed) expect(await readable(page)).toContain(text);
      expect(await title?.evaluate((field) => field.isConnected)).toBe(true);
    };
    const cookie = async () =>
      (await context.cookies()).find(({ name }) => name === "__Host-session")?.value;
    const before = await cookie();
    await signInElsewhere(context, 0);
    expect(await cookie()).not.toBe(before);
    expect(await returnToFront(page)).toBe(200);
    await stays();

    await page.route("**/v1/me", (route) => route.abort("connectionreset"));
    const lost = page.waitForEvent("requestfailed");
    const answered = returnToFront(page);
    await lost;
    await stays();
    await page.unroute("**/v1/me");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(await answered).toBe(200);
    await stays();
  });

  test("with the API out of reach the app says so and opens once it answers", async ({ page }) => {
    await openInstalled(page, "/");
    await signInAs(page, traveler(0));
    let sent = 0;
    await page.route("**/v1/me", (route) => {
      sent += 1;
      return route.abort("connectionrefused");
    });
    await page.reload();
    // Asked three times, about 1 s and then 3 s apart, before it says so.
    await expect(page.getByRole("heading", { name: "Whenture can't be reached" })).toBeVisible({
      timeout: 15_000,
    });
    expect(sent).toBe(3);
    await expect(signInButton(page)).toHaveCount(0);
    await page.unroute("**/v1/me");
    const tryAgain = page.getByRole("button", { name: "Try again" });
    await expectThumbSized(tryAgain);
    await tryAgain.click();
    await expect(trips(page)).toHaveAttribute("data-user-id", traveler(0).userId);
  });
});
