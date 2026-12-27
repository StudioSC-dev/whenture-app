import {
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type Route,
  test,
} from "@playwright/test";
import { tokens } from "@whenture/tokens";
import {
  accountButton,
  chooseTheme,
  MONTH_URL,
  navigateInApp,
  openAccountMenu,
  signIn,
  signOut as signOutFromMenu,
} from "./helpers.ts";
import { FEB } from "./month/fixtures.ts";
import { dateCell, monthRequests, pick, stubMonths } from "./month/support.ts";

/*
 * The shell of the home build: When holds the year and the month, You is a coming-later page, and
 * the account menu holds the theme and sign-out. The API is stubbed, so no worker shares state.
 */

test.use({ viewport: { width: 1280, height: 800 } });

/** Every API request any page of the context attempts, from before the first navigation. */
function trackApi(context: BrowserContext): URL[] {
  const urls: URL[] = [];
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/v1/")) urls.push(url);
  });
  return urls;
}

/** The requests made since `from`, as `/path?search`. */
function since(urls: readonly URL[], from: number): string[] {
  return urls.slice(from).map((url) => `${url.pathname}${url.search}`);
}

/** Every request a context has in flight, and when that last changed, by the test's clock. */
interface InFlight {
  open: Set<{ url(): string }>;
  changedAt: number;
}
const inFlight = new WeakMap<BrowserContext, InFlight>();

/**
 * Starts counting the requests `context` starts and finishes (or fails), once per context. Every
 * test in this file starts it before its first navigation, so a wait after a click counts every
 * request from just before that click.
 */
function watchInFlight(context: BrowserContext): InFlight {
  const known = inFlight.get(context);
  if (known) return known;
  const watch: InFlight = { open: new Set(), changedAt: Date.now() };
  context.on("request", (request) => {
    watch.open.add(request);
    watch.changedAt = Date.now();
  });
  const done = (request: { url(): string }) => {
    if (watch.open.delete(request)) watch.changedAt = Date.now();
  };
  context.on("requestfinished", done);
  context.on("requestfailed", done);
  inFlight.set(context, watch);
  return watch;
}

test.beforeEach(({ context }) => {
  watchInFlight(context);
});

/**
 * Waits until no request of the page's context has been in flight for `ms` milliseconds, counted
 * from the later of this call and the last request starting or ending.
 */
async function quiet(page: Page, ms = 500): Promise<void> {
  const watch = watchInFlight(page.context());
  const from = Date.now();
  const deadline = from + 15_000;
  while (watch.open.size > 0 || Date.now() - Math.max(from, watch.changedAt) < ms) {
    if (Date.now() > deadline) {
      const open = [...watch.open].map((request) => request.url());
      throw new Error(`requests still in flight: ${open.join(", ")}`);
    }
    await page.waitForTimeout(50);
  }
}

/** The view's own element visible, then no request in flight for 500 ms: the view has settled. */
async function settled(page: Page, ready: Locator): Promise<void> {
  await expect(ready).toBeVisible();
  await quiet(page);
}

const YOU = {
  heading: "You",
  text: "Your profile and travel settings will be here. The theme is in the account menu.",
};

test.describe("the coming-later page", () => {
  test("You is a coming-later page that makes no request when loaded directly", async ({
    page,
    context,
  }) => {
    const urls = trackApi(context);
    await stubMonths(page);

    // The control: the year, loaded directly and signed in, reads the year
    let from = urls.length;
    await page.goto("/");
    await settled(page, page.getByLabel("Bearer token"));
    expect(since(urls, from), "the bearer screen reads nothing").toEqual([]);
    from = urls.length;
    await signIn(page, "any-bearer");
    await settled(page, page.getByTestId("year-grid"));
    expect(since(urls, from)).toEqual(["/v1/year"]);

    from = urls.length;
    await page.goto("/you");
    await settled(page, page.getByLabel("Bearer token"));
    expect(since(urls, from), "the bearer screen reads nothing").toEqual([]);
    from = urls.length;
    await signIn(page, "any-bearer");
    await settled(page, page.getByRole("heading", { level: 1, name: YOU.heading }));
    const main = page.getByRole("main");
    await expect(main).toHaveCount(1);
    await expect(main).toHaveAttribute("data-page", "you-later");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText(YOU.heading);
    await expect(main.getByRole("heading", { level: 1 })).toBeFocused();
    await expect(main.locator("[data-slot=empty-title]")).toHaveText("Coming later");
    await expect(main.locator("[data-slot=empty-description]")).toHaveText(YOU.text);
    expect(since(urls, from)).toEqual([]);
  });

  test("a signed-out deep link to the month shows it after sign-in with one month request", async ({
    page,
    context,
  }) => {
    const urls = trackApi(context);
    await stubMonths(page);
    await page.goto(MONTH_URL);
    await settled(page, page.getByLabel("Bearer token"));
    expect(new URL(page.url()).href).toBe(new URL(MONTH_URL, page.url()).href);
    expect(urls).toEqual([]);

    const from = urls.length;
    await signIn(page, "any-bearer");
    await settled(page, dateCell(page, FEB.bothTen));
    expect(new URL(page.url()).href).toBe(new URL(MONTH_URL, page.url()).href);
    expect(monthRequests(urls.slice(from))).toHaveLength(1);
    expect(urls.slice(from)).toHaveLength(1);
  });
});

const bearer = process.env.E2E_BEARER;

/** The real API's bearer, for the seeded watchlist. */
function requireBearer(): string {
  if (!bearer) throw new Error("E2E_BEARER is not set: run pnpm --filter @whenture/web e2e:local");
  return bearer;
}

/** The visible places nav: the top bar's from 768 px, the tab bar's below. */
const placesNav = (page: Page) => page.getByRole("navigation", { name: "Places" });
const topBar = (page: Page) => page.locator('[data-shell="top-bar"]');
const tabBar = (page: Page) => page.locator('[data-shell="tab-bar"]');
const showLocal = (page: Page) => page.getByRole("switch", { name: "Show local" });
const WIDTHS = [390, 767, 768, 1280] as const;

/** The names of the visible links marked current in a nav. */
async function currentNames(nav: Locator): Promise<string[]> {
  return (await nav.locator('a[aria-current="page"]').allTextContents()).map((text) => text.trim());
}

/** Two animation frames, so focus, scrolling and layout have caught up. */
async function frames(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

/** What "nothing happened" compares: the address, the history and the focused element. */
async function snapshot(page: Page) {
  return await page.evaluate(() => ({
    url: window.location.href,
    length: window.history.length,
    state: JSON.stringify(window.history.state),
    focus: document.activeElement?.outerHTML ?? null,
  }));
}

/** Year requests only, from a list of tracked API requests. */
const yearRequests = (urls: URL[]) => urls.filter((url) => url.pathname === "/v1/year");

/** The year grid, or the month's dates: what each home screen shows once it has loaded. */
const yearReady = (page: Page) => page.getByTestId("year-grid");
const monthReady = (page: Page) => dateCell(page, FEB.bothTen);

test.describe("the places", () => {
  test("When holds the year and the month, and there is no Trips place", async ({
    page,
    context,
  }) => {
    const urls = trackApi(context);
    await stubMonths(page);
    await page.goto("/");
    await signIn(page, "any-bearer");
    await settled(page, yearReady(page));
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      const nav = placesNav(page);
      await expect(nav).toHaveCount(1);
      await expect((width >= 768 ? topBar(page) : tabBar(page)).getByRole("link")).not.toHaveCount(
        0,
      );
      expect((await nav.getByRole("link").allTextContents()).map((text) => text.trim())).toEqual([
        "When",
        "You",
      ]);
      await expect(nav.getByRole("link", { name: "When" })).toHaveAttribute("href", "/");
      await expect(nav.getByRole("link", { name: "You" })).toHaveAttribute("href", "/you");
      await expect(page.getByRole("link", { name: "New trip", includeHidden: true })).toHaveCount(
        0,
      );
      await expect(page.getByRole("link", { name: /Trips/, includeHidden: true })).toHaveCount(0);
      await expect(page.locator('a[href="/when"]')).toHaveCount(0);

      // The year and the month mark When; You, reached by its link, marks You and asks for nothing
      await expect(page).toHaveURL(/\/$/);
      expect(await currentNames(nav), `${width} year`).toEqual(["When"]);
      const from = urls.length;
      await nav.getByRole("link", { name: "You" }).click();
      const you = page.getByRole("heading", { level: 1, name: "You" });
      await settled(page, you);
      await expect(you).toBeFocused();
      expect(await currentNames(nav), `${width} You`).toEqual(["You"]);
      expect(urls.slice(from), `${width} You`).toEqual([]);
      await navigateInApp(page, MONTH_URL);
      await settled(page, monthReady(page));
      expect(await currentNames(nav), `${width} month`).toEqual(["When"]);
      await nav.getByRole("link", { name: "When" }).click();
      await settled(page, yearReady(page));
    }
  });

  test("When on the year does nothing for every year address, and When from the month opens the unfiltered year", async ({
    page,
    context,
  }) => {
    const urls = trackApi(context);
    await stubMonths(page);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      for (const address of ["/", "/?local=true", "/?local=false", "/?from=1999-01"]) {
        await page.goto(address);
        await signIn(page, "any-bearer");
        await settled(page, yearReady(page));
        const checked = await showLocal(page).isChecked();
        expect(checked, address).toBe(address === "/?local=true");
        const when = placesNav(page).getByRole("link", { name: "When" });
        await expect(when).toHaveAttribute("aria-current", "page");
        await when.focus();
        for (const press of ["click", "Enter"] as const) {
          const label = `${width} ${address} ${press}`;
          const before = await snapshot(page);
          const from = urls.length;
          if (press === "click") await when.click();
          else await page.keyboard.press("Enter");
          await frames(page);
          await quiet(page);
          await frames(page);
          expect(await snapshot(page), label).toEqual(before);
          expect(urls.slice(from), label).toEqual([]);
          expect(await showLocal(page).isChecked(), label).toBe(checked);
        }
      }

      // From the month: the unfiltered year, one new history entry, one year request, and Back
      await page.goto(`/?local=true`);
      await signIn(page, "any-bearer");
      await settled(page, yearReady(page));
      await navigateInApp(page, MONTH_URL);
      await settled(page, monthReady(page));
      const length = await page.evaluate(() => window.history.length);
      const from = urls.length;
      await placesNav(page).getByRole("link", { name: "When" }).click();
      await settled(page, yearReady(page));
      expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe("/");
      expect(await page.evaluate(() => window.history.length)).toBe(length + 1);
      const years = yearRequests(urls.slice(from));
      expect(years.map((url) => url.search)).toEqual([""]);
      expect(urls.slice(from)).toHaveLength(1);
      await expect(showLocal(page)).not.toBeChecked();
      await page.goBack();
      await settled(page, monthReady(page));
      expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(MONTH_URL);
    }
  });

  test("You at its own address does nothing", async ({ page, context }) => {
    const urls = trackApi(context);
    await stubMonths(page);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      // The control: the tracker records the year read after sign-in on the year
      const loaded = urls.length;
      await page.goto("/");
      await signIn(page, "any-bearer");
      await settled(page, yearReady(page));
      expect(since(urls, loaded), `${width} the year read is recorded`).toEqual(["/v1/year"]);
      const you = placesNav(page).getByRole("link", { name: "You" });
      await you.click();
      await settled(page, page.getByRole("heading", { level: 1, name: "You" }));
      await expect(you).toHaveAttribute("aria-current", "page");
      await you.focus();
      for (const press of ["click", "Enter"] as const) {
        const label = `${width} /you ${press}`;
        const before = await snapshot(page);
        const from = urls.length;
        if (press === "click") await you.click();
        else await page.keyboard.press("Enter");
        await frames(page);
        await quiet(page);
        await frames(page);
        expect(await snapshot(page), label).toEqual(before);
        expect(urls.slice(from), label).toEqual([]);
      }
    }
  });

  test("the year's month links, the month's date selection and their requests work under When", async ({
    page,
    context,
  }) => {
    const urls = trackApi(context);
    await stubMonths(page);
    await page.goto("/");
    await signIn(page, "any-bearer");
    await settled(page, yearReady(page));
    expect(yearRequests(urls)).toHaveLength(1);

    // A month link opens its own address with one month request
    const link = yearReady(page).getByRole("link").first();
    const href = (await link.getAttribute("href")) ?? "";
    expect(href).toMatch(/^\/destinations\/[^/]+\/month\?/);
    const month = new URL(href, page.url()).searchParams.get("month");
    let from = urls.length;
    await link.click();
    await settled(page, page.locator(`[data-testid="month-heading"][data-month="${month}"]`));
    expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(href);
    expect(monthRequests(urls.slice(from))).toHaveLength(1);
    expect(urls.slice(from)).toHaveLength(1);
    expect(await currentNames(placesNav(page))).toEqual(["When"]);

    // The fixture month: picking a range works and asks for nothing
    from = urls.length;
    await navigateInApp(page, MONTH_URL);
    await settled(page, monthReady(page));
    expect(monthRequests(urls.slice(from))).toHaveLength(1);
    from = urls.length;
    await pick(page, "2027-02-03");
    await pick(page, "2027-02-13");
    await expect(page.getByTestId("range-summary")).toHaveText(
      "Wed, Feb 3 → Sat, Feb 13 · 10 nights",
    );
    await quiet(page);
    expect(urls.slice(from)).toEqual([]);

    // The month's own Year view link: one year request
    from = urls.length;
    await page.getByRole("link", { name: "Year view", exact: true }).click();
    await settled(page, yearReady(page));
    expect(yearRequests(urls.slice(from))).toHaveLength(1);
    expect(urls.slice(from)).toHaveLength(1);
    expect(await currentNames(placesNav(page))).toEqual(["When"]);
  });
});

/**
 * Where the focused element is: in the page (its index among the page controls, and what is wrong
 * with its place), in the named bar, or elsewhere. Runs in the page.
 */
function focusPlace(bar: "top-bar" | "tab-bar") {
  const tabbables = (): Element[] => {
    const page = document.querySelector('[data-shell="page"]');
    if (!page) return [];
    return [
      ...page.querySelectorAll("a[href], button, input, select, textarea, summary, [tabindex]"),
    ].filter(
      (element) =>
        element instanceof HTMLElement &&
        element.tabIndex >= 0 &&
        !(element as HTMLButtonElement).disabled &&
        element.closest("[inert]") === null &&
        element.checkVisibility({ visibilityProperty: true }),
    );
  };
  const element = document.activeElement;
  if (!element || element === document.body) return { where: "none" as const };
  if (element.closest(`[data-shell="${bar}"]`)) return { where: "bar" as const };
  const index = tabbables().indexOf(element);
  if (index < 0) return { where: "other" as const, html: element.outerHTML.slice(0, 120) };
  const box = element.getBoundingClientRect();
  const problems: string[] = [];
  const slack = 0.5;
  if (
    box.top < -slack ||
    box.left < -slack ||
    box.bottom > window.innerHeight + slack ||
    box.right > window.innerWidth + slack
  )
    problems.push(`outside the viewport ${JSON.stringify(box)}`);
  const edge = document.querySelector(`[data-shell="${bar}"]`)?.getBoundingClientRect();
  if (edge && bar === "top-bar" && box.top < edge.bottom - slack)
    problems.push(`under the top bar (${box.top} < ${edge.bottom})`);
  if (edge && bar === "tab-bar" && box.bottom > edge.top + slack)
    problems.push(`under the tab bar (${box.bottom} > ${edge.top})`);
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent === document.body || parent === document.documentElement) break;
    const style = getComputedStyle(parent);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const clip = parent.getBoundingClientRect();
    if (
      box.top < clip.top - slack ||
      box.left < clip.left - slack ||
      box.bottom > clip.bottom + slack ||
      box.right > clip.right + slack
    )
      problems.push(`clipped by ${parent.tagName.toLowerCase()}.${parent.className}`);
    break;
  }
  return {
    where: "page" as const,
    index,
    problems,
    html: element.outerHTML.slice(0, 120),
  };
}

/**
 * Walks the page with one key until `stop` says so, checking every page control focused on the way
 * once focus has settled. Returns how many different page controls it focused.
 */
async function walk(
  page: Page,
  key: "Tab" | "Shift+Tab",
  bar: "top-bar" | "tab-bar",
  label: string,
): Promise<number> {
  const total = await countTabbables(page);
  const seen = new Set<number>();
  for (let presses = 0; presses < total * 2 + 20; presses++) {
    await page.keyboard.press(key);
    await frames(page);
    const place = await page.evaluate(focusPlace, bar);
    if (place.where === "page") {
      expect(place.problems, `${label}: ${place.html}`).toEqual([]);
      seen.add(place.index);
    } else if (seen.size > 0 && (place.where === "bar" || place.where === "none")) {
      if (seen.size !== total) {
        const names = await tabbableNames(page);
        expect(
          names.filter((_, index) => seen.has(index)),
          `${label}: the walk missed some`,
        ).toEqual(names);
      }
      return seen.size;
    }
  }
  throw new Error(`${label}: the walk never left the page`);
}

/** The page controls Tab reaches, each as the start of its markup. */
async function tabbableNames(page: Page): Promise<string[]> {
  return await page.evaluate(() => {
    const page = document.querySelector('[data-shell="page"]');
    if (!page) return [];
    return [
      ...page.querySelectorAll("a[href], button, input, select, textarea, summary, [tabindex]"),
    ]
      .filter(
        (element) =>
          element instanceof HTMLElement &&
          element.tabIndex >= 0 &&
          !(element as HTMLButtonElement).disabled &&
          element.closest("[inert]") === null &&
          element.checkVisibility({ visibilityProperty: true }),
      )
      .map((element) => element.outerHTML.slice(0, 160));
  });
}

/** How many controls the page has for Tab, before any walk. */
async function countTabbables(page: Page): Promise<number> {
  return (await page.evaluate(() => {
    const page = document.querySelector('[data-shell="page"]');
    if (!page) return 0;
    return [
      ...page.querySelectorAll("a[href], button, input, select, textarea, summary, [tabindex]"),
    ].filter(
      (element) =>
        element instanceof HTMLElement &&
        element.tabIndex >= 0 &&
        !(element as HTMLButtonElement).disabled &&
        element.closest("[inert]") === null &&
        element.checkVisibility({ visibilityProperty: true }),
    ).length;
  })) as number;
}

/** Focus off every control, at the top of the page: the next Tab starts the walk. */
async function toTop(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    // Focus on the page itself, so the walk starts from the page's edge, not a blurred field
    document.body.setAttribute("tabindex", "-1");
    document.body.focus({ preventScroll: true });
    document.body.removeAttribute("tabindex");
  });
  await frames(page);
}

/** Focus off every control, at the end of the page: the next Shift+Tab starts from the end. */
async function toEnd(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    // Focus on the page itself, so the walk starts from the page's edge, not a blurred field
    document.body.setAttribute("tabindex", "-1");
    document.body.focus({ preventScroll: true });
    document.body.removeAttribute("tabindex");
  });
  await frames(page);
}

/**
 * Starts recording the shell's motion: animation and transition events, and every frame the running
 * animations, whose target is a `[data-shell]` element itself or inside a places or sections nav.
 */
async function recordShellMotion(page: Page): Promise<void> {
  await page.evaluate(() => {
    const shell = (target: EventTarget | Element | null | undefined) =>
      target instanceof Element &&
      (target.hasAttribute("data-shell") ||
        target.closest('nav[aria-label="Places"], nav[aria-label="Trip sections"]') !== null);
    const seen: string[] = [];
    const record = (event: Event) => {
      if (shell(event.target))
        seen.push(`${event.type} ${(event.target as Element).outerHTML.slice(0, 80)}`);
    };
    document.addEventListener("animationstart", record, true);
    document.addEventListener("transitionrun", record, true);
    const tick = () => {
      for (const animation of document.getAnimations()) {
        const target = (animation.effect as KeyframeEffect | null)?.target;
        if (shell(target)) seen.push(`running ${(target as Element).outerHTML.slice(0, 80)}`);
      }
      (window as unknown as { shellMotionFrame: number }).shellMotionFrame =
        requestAnimationFrame(tick);
    };
    tick();
    (window as unknown as { shellMotion: string[] }).shellMotion = seen;
  });
}

/** Stops the recording and answers what it saw. */
async function shellMotion(page: Page): Promise<string[]> {
  return await page.evaluate(() => {
    const view = window as unknown as { shellMotion: string[]; shellMotionFrame: number };
    cancelAnimationFrame(view.shellMotionFrame);
    return view.shellMotion;
  });
}

/** Every shell control's transition that is not none: the places, New trip, the sections, the account button. */
async function shellTransitions(page: Page): Promise<string[]> {
  return await page.evaluate(() =>
    [
      ...document.querySelectorAll(
        '[data-shell="top-bar"] a, [data-shell="top-bar"] button, [data-shell="tab-bar"] a, nav[aria-label="Trip sections"] a, [data-shell="account-row"] [aria-haspopup]',
      ),
    ]
      .map((control) => getComputedStyle(control).transitionProperty)
      .filter((property) => property !== "none"),
  );
}

/** Clicks a visible element at its centre by mouse, so nothing scrolls it into view first. */
async function clickAt(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox();
  if (!box) throw new Error("not on screen");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

/**
 * Records when the next click lands and the first animation frame after it on which the place
 * named `place` is current in the visible places nav and a `ready` element, reading `words` if
 * given, shows on screen (visible and with a box), by the page's own clock.
 */
async function watchAnswer(
  page: Page,
  place: string,
  ready: string,
  words: string | null,
): Promise<void> {
  await page.evaluate(
    ({ place, ready, words }) => {
      const view = window as unknown as {
        clickAt: number | undefined;
        shownAt: number | undefined;
      };
      view.clickAt = undefined;
      view.shownAt = undefined;
      document.addEventListener(
        "click",
        () => {
          view.clickAt = performance.now();
        },
        { capture: true, once: true },
      );
      const shows = (element: Element) => {
        const box = element.getBoundingClientRect();
        return (
          box.width > 0 &&
          box.height > 0 &&
          element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        );
      };
      const check = () => {
        if (view.clickAt !== undefined) {
          const current = [
            ...document.querySelectorAll('nav[aria-label="Places"] a[aria-current="page"]'),
          ]
            .filter(shows)
            .map((link) => link.textContent?.trim());
          const loading = [...document.querySelectorAll(ready)].some(
            (element) =>
              (words === null || element.textContent?.trim() === words) && shows(element),
          );
          if (current.includes(place) && loading) {
            view.shownAt = performance.now();
            return;
          }
        }
        requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    },
    { place, ready, words },
  );
}

/** How long, in milliseconds, from the click to the answer `watchAnswer` waited for. */
async function answerTime(page: Page): Promise<number> {
  return await page.evaluate(() => {
    const view = window as unknown as { clickAt: number | undefined; shownAt: number | undefined };
    return (view.shownAt ?? Number.POSITIVE_INFINITY) - (view.clickAt ?? 0);
  });
}

test.describe("nothing under a bar", () => {
  test("nothing on a page sits under the phone tab bar", async ({ page }) => {
    await stubMonths(page);
    await page.setViewportSize({ width: 390, height: 600 });
    await page.goto(MONTH_URL);
    await signIn(page, "any-bearer");
    await settled(page, monthReady(page));
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await frames(page);
    const place = await page.evaluate(() => {
      const main = document.querySelector("main");
      const controls = main
        ? [...main.querySelectorAll("a[href], button, input, select, textarea, [tabindex]")].filter(
            (element) => element.checkVisibility({ visibilityProperty: true }),
          )
        : [];
      const last = controls.at(-1)?.getBoundingClientRect();
      const bar = document.querySelector('[data-shell="tab-bar"]')?.getBoundingClientRect();
      return { last: last?.bottom ?? null, bar: bar?.top ?? null, scrolled: window.scrollY };
    });
    expect(place.last).not.toBeNull();
    expect(place.scrolled, "the month is taller than the phone").toBeGreaterThan(0);
    expect(place.last ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(place.bar ?? 0);
  });

  test("keyboard focus is never left under a bar", async ({ page }) => {
    await stubMonths(page);
    await page.setViewportSize({ width: 390, height: 600 });
    await page.goto(MONTH_URL);
    await signIn(page, "any-bearer");
    await settled(page, monthReady(page));
    await toTop(page);
    const count = await countTabbables(page);
    expect(count).toBeGreaterThanOrEqual(5);
    expect(await walk(page, "Tab", "tab-bar", "390 Tab")).toBe(count);
    expect(await walk(page, "Shift+Tab", "tab-bar", "390 Shift+Tab")).toBe(count);

    await page.setViewportSize({ width: 1280, height: 600 });
    await frames(page);
    await toEnd(page);
    // From 768 px the account row is hidden, so the page's controls are the phone's less its
    // account button; the walk still meets every one.
    const wide = await countTabbables(page);
    expect(wide).toBe(count - 1);
    expect(await walk(page, "Shift+Tab", "top-bar", "1280 Shift+Tab")).toBe(wide);
  });

  test("the shell adds no main landmark", async ({ page }) => {
    await stubMonths(page);
    await page.goto("/");
    await signIn(page, "any-bearer");
    for (const [address, ready] of [
      ["/", yearReady(page)],
      [MONTH_URL, monthReady(page)],
      ["/you", page.getByRole("heading", { level: 1, name: "You" })],
    ] as const) {
      await navigateInApp(page, address);
      await settled(page, ready);
      const found = await page.evaluate(() =>
        [...document.querySelectorAll("main, [role=main]")].map(
          (main) => main.closest('[data-shell="page"]') !== null,
        ),
      );
      expect(found, address).toEqual([true]);
    }
  });
});

test.describe("changing place", () => {
  test("changing place or trip section plays no shell animation and starts at the top", async ({
    page,
  }) => {
    // The seeded watchlist's year, from the real API; the month from the fixture
    await stubMonths(page);
    await page.route(
      (url) => url.pathname === "/v1/year",
      (route) => route.continue(),
    );
    await page.setViewportSize({ width: 390, height: 600 });
    await page.goto("/");
    await signIn(page, requireBearer());
    await settled(page, yearReady(page));
    expect(await shellTransitions(page)).toEqual([]);
    expect(
      await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight),
      "the year is taller than the phone",
    ).toBeGreaterThan(0);

    await navigateInApp(page, MONTH_URL);
    await settled(page, monthReady(page));
    await page.evaluate(() => window.scrollTo(0, 400));
    await frames(page);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await recordShellMotion(page);
    await clickAt(page, tabBar(page).getByRole("link", { name: "When" }));
    await expect(yearReady(page)).toBeVisible();
    await frames(page);
    expect(await shellMotion(page)).toEqual([]);
    expect(await page.evaluate(() => window.scrollY), "the year starts at the top").toBe(0);
    expect(await shellTransitions(page)).toEqual([]);
  });

  test("a place change answers within 400 ms while the next page's read is held", async ({
    page,
  }) => {
    await stubMonths(page);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(MONTH_URL);
      await signIn(page, "any-bearer");
      await settled(page, monthReady(page));
      let release = () => {};
      const held = new Promise<void>((done) => {
        release = done;
      });
      const seen: string[] = [];
      const hold = async (route: Route) => {
        seen.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
        await held;
        await route.fallback();
      };
      const isYear = (url: URL) => url.pathname === "/v1/year";
      await page.route(isYear, hold);
      const when = placesNav(page).getByRole("link", { name: "When" });
      await watchAnswer(page, "When", '[data-testid="year-loading"]', null);
      await when.click();
      await expect
        .poll(() => seen, `${width}: the read reaches the hold`)
        .toEqual(["GET /v1/year"]);
      await expect
        .poll(() => answerTime(page), `${width}: current and loading within 400 ms`)
        .toBeLessThanOrEqual(400);
      expect(seen, `${width}: the read is still held`).toEqual(["GET /v1/year"]);
      await expect(when).toHaveAttribute("aria-current", "page");
      await expect(page.getByTestId("year-loading")).toBeVisible();
      release();
      await settled(page, yearReady(page));
      await page.unroute(isYear, hold);
    }
  });
});

const SCHEMES = ["light", "dark"] as const;
type Scheme = (typeof SCHEMES)[number];

/** A token's colour as the browser computes it. */
function rgb(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
}

/** The system's scheme, with reduced motion so colours change at once; then two frames. */
async function applyScheme(page: Page, scheme: Scheme): Promise<void> {
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  await expect(page.locator("body")).toHaveCSS("background-color", rgb(tokens.page[scheme]));
  await frames(page);
}

/** A token colour at `percent` opacity, as the browser computes Tailwind's `/<percent>`. */
async function mixed(page: Page, hex: string, percent: number): Promise<string> {
  return await page.evaluate(
    ({ hex, percent }) => {
      const probe = document.createElement("div");
      probe.style.backgroundColor = `color-mix(in oklab, ${hex} ${percent}%, transparent)`;
      document.body.append(probe);
      const colour = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return colour;
    },
    { hex, percent },
  );
}

/** The box and computed values the bar checks read from one element. */
async function look(target: Locator) {
  return await target.evaluate((element) => {
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    return {
      box: { x: box.x, y: box.y, width: box.width, height: box.height },
      background: style.backgroundColor,
      color: style.color,
      borderColor: style.borderTopColor,
      borderTop: style.borderTopWidth,
      borderTopColor: style.borderTopColor,
      radius: style.borderTopLeftRadius,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      gap: style.columnGap,
      paddingLeft: style.paddingLeft,
    };
  });
}

/**
 * The top bar at 1280 px and the tab bar at 390 px, as sections 5.3 and 5.4 draw them, in the
 * scheme now applied. `current` names the place marked current on this page.
 */
async function expectBars(
  page: Page,
  scheme: Scheme,
  current: string,
  others: readonly string[],
  newTrip: boolean,
): Promise<void> {
  const label = (what: string) => `${scheme}: ${what}`;
  const inkMix = (percent: number) => mixed(page, tokens.bannerInk[scheme], percent);

  // Desktop: the top bar, no tab bar
  await page.setViewportSize({ width: 1280, height: 800 });
  await frames(page);
  await expect(topBar(page)).toBeVisible();
  await expect(tabBar(page)).toBeHidden();
  const bar = await look(topBar(page));
  expect(bar.background, label("top bar fill")).toBe(rgb(tokens.banner[scheme]));
  expect(bar.background, label("top bar fill differs by theme")).not.toBe(
    rgb(tokens.banner[scheme === "light" ? "dark" : "light"]),
  );
  expect(bar.box.height, label("top bar height")).toBe(64);
  const mark = topBar(page).locator("[data-whenture=mark]");
  expect((await look(mark.locator("> span").last())).color, label("the mark")).toBe(
    rgb(tokens.bannerInk[scheme]),
  );
  expect((await look(mark.locator("> span").first())).background, label("the mark's tile")).toBe(
    await inkMix(12),
  );
  const nav = topBar(page).getByRole("navigation", { name: "Places" });
  const now = await look(nav.getByRole("link", { name: current }));
  expect(now.color, label("current place")).toBe(rgb(tokens.bannerInk[scheme]));
  expect(now.background, label("current pill")).toBe(await inkMix(12));
  expect(now.borderColor, label("current pill edge")).toBe(await inkMix(22));
  expect(now.borderTop, label("current pill edge")).toBe("1px");
  expect(now.box.height, label("place height")).toBe(44);
  expect([now.fontSize, now.fontWeight, now.gap], label("place text")).toEqual([
    "15px",
    "500",
    "8px",
  ]);
  expect((await look(nav.getByRole("link", { name: current }).locator("svg"))).box.width).toBe(20);
  for (const name of others) {
    const other = await look(nav.getByRole("link", { name }));
    expect(other.color, label(`${name} text`)).toBe(rgb(tokens.bannerInkMuted[scheme]));
    expect(other.color, label(`${name} differs from current`)).not.toBe(now.color);
    expect(other.background, label(`${name} has no pill`)).toBe("rgba(0, 0, 0, 0)");
    expect([other.borderTop, other.borderColor], label(`${name} edge`)).toEqual([
      "1px",
      "rgba(0, 0, 0, 0)",
    ]);
    expect(other.box.height).toBe(44);
  }
  const plus = topBar(page).getByRole("link", { name: "New trip", exact: true });
  if (newTrip) {
    const button = await look(plus);
    expect(button.background, label("New trip fill")).toBe(
      rgb(scheme === "light" ? tokens.page.light : tokens.ink.dark),
    );
    expect(button.color, label("New trip text")).toBe(
      rgb(scheme === "light" ? tokens.ink.light : tokens.banner.dark),
    );
    expect([button.radius, button.box.height], label("New trip shape")).toEqual(["12px", 44]);
    expect((await look(plus.locator("svg"))).box.width).toBe(20);
  } else await expect(plus).toHaveCount(0);

  // Phone: the tab bar, no top bar
  await page.setViewportSize({ width: 390, height: 800 });
  await frames(page);
  await expect(tabBar(page)).toBeVisible();
  await expect(topBar(page)).toBeHidden();
  const tabs = await look(tabBar(page));
  expect(tabs.background, label("tab bar fill")).toBe(
    await mixed(page, tokens.surface[scheme], 95),
  );
  expect(tabs.background, label("tab bar fill differs from the top bar's")).not.toBe(
    bar.background,
  );
  expect([tabs.borderTop, tabs.borderTopColor], label("tab bar edge")).toEqual([
    "1px",
    rgb(tokens.border[scheme]),
  ]);
  const links = tabBar(page).getByRole("link");
  const count = await links.count();
  expect(count).toBe(others.length + 1);
  const row = (await look(tabBar(page).locator("> div"))).box;
  const column = (row.width - 24 - 4 * (count - 1)) / count;
  for (let index = 0; index < count; index++) {
    const link = await look(links.nth(index));
    expect(link.box.width, label(`tab ${index} width`)).toBeCloseTo(column, 0);
    expect(link.box.height, label(`tab ${index} height`)).toBeGreaterThanOrEqual(44);
    expect(link.fontSize).toBe("12px");
    expect((await look(links.nth(index).locator("svg"))).box.width).toBe(24);
  }
  const tab = tabBar(page).getByRole("link", { name: current });
  const tabBox = (await look(tab)).box;
  const pill = await look(tab.locator("[data-pill]"));
  expect(pill.background, label("tab pill")).toBe(rgb(tokens.surfaceSunken[scheme]));
  expect(pill.background).not.toBe(tabs.background);
  expect(pill.box.width, label("tab pill width")).toBeCloseTo(tabBox.width - 24, 0);
  expect(pill.box.x - tabBox.x, label("tab pill centred")).toBeCloseTo(12, 0);
  expect((await look(tab)).color, label("current tab")).toBe(rgb(tokens.ink[scheme]));
  for (const name of others)
    expect((await look(tabBar(page).getByRole("link", { name }))).color, label(name)).toBe(
      rgb(tokens.inkMuted[scheme]),
    );
}

test.describe("the bars as drawn", () => {
  test("the top bar shows from 768 px and the tab bar below it, as drawn, in both themes", async ({
    page,
  }) => {
    await stubMonths(page);
    await page.goto("/");
    await signIn(page, "any-bearer");
    await settled(page, yearReady(page));
    for (const scheme of SCHEMES) {
      await applyScheme(page, scheme);
      await expectBars(page, scheme, "When", ["You"], false);
    }
  });
});

const accountRow = (page: Page) => page.locator('[data-shell="account-row"]');

/** Every running animation and transition on the page has finished. */
async function animationsDone(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))),
  );
}

/** Signs in with a pasted bearer, the API stubbed, and waits for the year. */
async function enterShell(page: Page): Promise<void> {
  await stubMonths(page);
  await page.goto("/");
  await signIn(page, "any-bearer");
  await settled(page, yearReady(page));
}

/** A reload drops the pasted bearer: sign in again from the bearer screen. */
async function afterReload(page: Page): Promise<void> {
  await signIn(page, "any-bearer");
  await settled(page, yearReady(page));
}

test.describe("the account menu", () => {
  test("the account button shows only when signed in", async ({ page }) => {
    const anyAccountButton = page.getByRole("button", {
      name: "Account and settings",
      exact: true,
      includeHidden: true,
    });
    await stubMonths(page);
    await page.goto("/");
    await expect(page.getByLabel("Bearer token")).toBeVisible();
    await expect(anyAccountButton).toHaveCount(0);
    await expect(accountButton(page)).toHaveCount(0);

    await signIn(page, "any-bearer");
    await settled(page, yearReady(page));
    await expect(anyAccountButton).toHaveCount(2);
    for (const [width, shown, hidden] of [
      [1280, topBar(page), accountRow(page)],
      [390, accountRow(page), topBar(page)],
    ] as const) {
      await page.setViewportSize({ width, height: 800 });
      await expect(accountButton(page), `${width}`).toHaveCount(1);
      await expect(shown.getByRole("button", { name: "Account and settings" })).toBeVisible();
      await expect(hidden.getByRole("button", { name: "Account and settings" })).toHaveCount(0);
    }
  });
});

type Shown = { classes: string[]; scheme: string; background: string };

/** What the page shows of the theme: <html>'s theme classes, its colour scheme and the page's fill. */
async function shownTheme(page: Page): Promise<Shown> {
  return await page.evaluate(() => ({
    classes: ["light", "dark"].filter((name) => document.documentElement.classList.contains(name)),
    scheme: getComputedStyle(document.documentElement).colorScheme,
    background: getComputedStyle(document.body).backgroundColor,
  }));
}

/** What a page in `scheme` shows, with the class of a pick or none. */
function themeOf(scheme: Scheme, picked: boolean): Shown {
  return { classes: picked ? [scheme] : [], scheme, background: rgb(tokens.page[scheme]) };
}

const otherScheme = (scheme: Scheme): Scheme => (scheme === "light" ? "dark" : "light");
const PICK_NAMES = { light: "Light", dark: "Dark" } as const;
const keptTheme = (page: Page) => page.evaluate(() => localStorage.getItem("whenture.theme"));
const menuPopover = (page: Page) => page.locator('[data-slot="dropdown-menu-content"]');

/** The checked theme in the open menu. */
async function checkedTheme(page: Page): Promise<string[]> {
  return await page
    .getByRole("menuitemradio")
    .and(page.locator('[aria-checked="true"]'))
    .allTextContents();
}

type FirstFrame = Shown & { kept: string | null; rendered: number };

/**
 * Records, on the first animation frame after <body> exists, what the theme shows, the kept value
 * and how much the app has rendered, on every page of the context.
 */
async function recordFirstFrame(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const record = () => {
      const root = document.documentElement;
      (window as unknown as { firstFrame: unknown }).firstFrame = {
        classes: ["light", "dark"].filter((name) => root.classList.contains(name)),
        scheme: getComputedStyle(root).colorScheme,
        background: getComputedStyle(document.body).backgroundColor,
        kept: localStorage.getItem("whenture.theme"),
        rendered: document.getElementById("root")?.childElementCount ?? -1,
      };
    };
    const watch = new MutationObserver(() => {
      if (!document.body) return;
      watch.disconnect();
      requestAnimationFrame(record);
    });
    watch.observe(document, { childList: true, subtree: true });
  });
}

const firstFrame = (page: Page) =>
  page.evaluate(() => (window as unknown as { firstFrame?: FirstFrame }).firstFrame ?? null);

/** Holds the entry script's response for a second, so the app renders nothing before then. */
async function holdEntryScript(page: Page, context: BrowserContext): Promise<string> {
  const html = await (await page.request.get("/")).text();
  const entry = /<script type="module"[^>]*\bsrc="([^"]+)"/.exec(html)?.[1];
  if (!entry) throw new Error("index.html has no module script");
  await context.route(`**${entry}`, async (route) => {
    await new Promise((done) => setTimeout(done, 1000));
    await route.continue();
  });
  return entry;
}

test.describe("the theme", () => {
  test("Light and Dark win over the opposite system setting, the open menu included", async ({
    page,
  }) => {
    await enterShell(page);
    for (const system of SCHEMES) {
      for (const pick of SCHEMES) {
        const label = `system ${system}, picked ${pick}`;
        const away = otherScheme(pick);
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.emulateMedia({ colorScheme: system, reducedMotion: "reduce" });
        await chooseTheme(page, PICK_NAMES[pick]);
        await frames(page);
        expect(await shownTheme(page), label).toEqual(themeOf(pick, true));
        expect(themeOf(pick, true).background).not.toBe(themeOf(away, true).background);
        expect(await keptTheme(page), label).toBe(pick);
        await expect(topBar(page), label).toHaveCSS("background-color", rgb(tokens.banner[pick]));
        expect(rgb(tokens.banner[pick])).not.toBe(rgb(tokens.banner[away]));
        await openAccountMenu(page);
        expect(await checkedTheme(page), label).toEqual([PICK_NAMES[pick]]);
        await expect(menuPopover(page), label).toHaveCSS(
          "background-color",
          rgb(tokens.surface[pick]),
        );
        expect(rgb(tokens.surface[pick])).not.toBe(rgb(tokens.surface[away]));
        await page.keyboard.press("Escape");
        await expect(page.getByRole("menu")).toHaveCount(0);

        await page.setViewportSize({ width: 390, height: 800 });
        await frames(page);
        const tabFill = await mixed(page, tokens.surface[pick], 95);
        expect(tabFill).not.toBe(await mixed(page, tokens.surface[away], 95));
        await expect(tabBar(page), label).toHaveCSS("background-color", tabFill);
        await openAccountMenu(page);
        await expect(menuPopover(page), label).toHaveCSS(
          "background-color",
          rgb(tokens.surface[pick]),
        );
        await page.keyboard.press("Escape");
        await expect(page.getByRole("menu")).toHaveCount(0);
      }
    }
  });

  test("a system change is followed only under Match system", async ({ page }) => {
    await enterShell(page);
    await page.evaluate(() => {
      (window as unknown as { samePage: boolean }).samePage = true;
    });
    // Match system, the default: the page follows each change at once
    for (const system of ["light", "dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: system, reducedMotion: "reduce" });
      await expect.poll(() => shownTheme(page), system).toEqual(themeOf(system, false));
    }
    // Light or Dark: a change is ignored
    for (const pick of SCHEMES) {
      await chooseTheme(page, PICK_NAMES[pick]);
      for (const system of [otherScheme(pick), pick, otherScheme(pick)]) {
        await page.emulateMedia({ colorScheme: system, reducedMotion: "reduce" });
        await frames(page);
        expect(await shownTheme(page), `picked ${pick}, system ${system}`).toEqual(
          themeOf(pick, true),
        );
      }
    }
    // Back to Match system: followed again
    await chooseTheme(page, "Match system");
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await expect.poll(() => shownTheme(page)).toEqual(themeOf("light", false));
    expect(
      await page.evaluate(() => (window as unknown as { samePage?: boolean }).samePage),
      "no reload",
    ).toBe(true);
  });

  test("a pick is on the page before it first renders, after a reload and in a new tab", async ({
    page,
    context,
  }) => {
    await recordFirstFrame(context);
    await enterShell(page);
    await holdEntryScript(page, context);

    // No key: no class, and everything follows the system
    for (const system of SCHEMES) {
      await page.emulateMedia({ colorScheme: system });
      await page.reload();
      await expect
        .poll(() => firstFrame(page), `no key, system ${system}`)
        .toEqual({ ...themeOf(system, false), kept: null, rendered: 0 });
      await afterReload(page);
    }

    // A pick, then a reload, against the opposite system
    for (const pick of SCHEMES) {
      await page.emulateMedia({ colorScheme: otherScheme(pick) });
      await chooseTheme(page, PICK_NAMES[pick]);
      await page.reload();
      await expect
        .poll(() => firstFrame(page), `picked ${pick}`)
        .toEqual({ ...themeOf(pick, true), kept: pick, rendered: 0 });
      await afterReload(page);
    }

    // A stored value that is not a pick: no class, the system's look, and gone before the app runs
    await page.evaluate(() => localStorage.setItem("whenture.theme", "sepia"));
    await page.emulateMedia({ colorScheme: "dark" });
    await page.reload();
    await expect
      .poll(() => firstFrame(page), "sepia")
      .toEqual({ ...themeOf("dark", false), kept: null, rendered: 0 });
    await afterReload(page);

    // A second tab opened after a pick loads in it
    await chooseTheme(page, "Light");
    const second = await context.newPage();
    await second.emulateMedia({ colorScheme: "dark" });
    await second.goto("/");
    await expect
      .poll(() => firstFrame(second), "second tab")
      .toEqual({ ...themeOf("light", true), kept: "light", rendered: 0 });
    await expect(second.locator("#root > *").first()).toBeVisible();
    expect(await shownTheme(second)).toEqual(themeOf("light", true));
    await second.close();
  });

  test("Match system forgets the pick, and a bad stored value is removed", async ({ page }) => {
    await enterShell(page);
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await chooseTheme(page, "Dark");
    expect(await keptTheme(page)).toBe("dark");
    expect(await shownTheme(page)).toEqual(themeOf("dark", true));

    await chooseTheme(page, "Match system");
    expect(await keptTheme(page)).toBeNull();
    expect(await shownTheme(page), "the system's, at once").toEqual(themeOf("light", false));
    await openAccountMenu(page);
    expect(await checkedTheme(page)).toEqual(["Match system"]);
    await page.keyboard.press("Escape");
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await expect.poll(() => shownTheme(page)).toEqual(themeOf("dark", false));

    // A bad value is removed on the next load, and counts as Match system
    await page.evaluate(() => localStorage.setItem("whenture.theme", "sepia"));
    expect(await keptTheme(page)).toBe("sepia");
    await page.reload();
    await afterReload(page);
    expect(await keptTheme(page)).toBeNull();
    expect(await shownTheme(page)).toEqual(themeOf("dark", false));
    await openAccountMenu(page);
    expect(await checkedTheme(page)).toEqual(["Match system"]);
    await page.keyboard.press("Escape");
  });
});

/**
 * Records the animations that run on the account menu's popover or inside it, by duration in ms.
 * It looks each time the popover comes, changes state or goes, and on every frame, so a cut
 * animation of 0.01 ms is seen too.
 */
async function recordMenuMotion(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { menuMotion: number[] };
    w.menuMotion = [];
    const seen = new Set<Animation>();
    const look = () => {
      for (const animation of document.getAnimations()) {
        const target = (animation.effect as KeyframeEffect | null)?.target;
        if (seen.has(animation) || !(target instanceof Element)) continue;
        if (!target.closest('[data-slot="dropdown-menu-content"]')) continue;
        seen.add(animation);
        const duration = animation.effect?.getComputedTiming().duration;
        w.menuMotion.push(typeof duration === "number" ? duration : Number.POSITIVE_INFINITY);
      }
    };
    new MutationObserver(look).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-entering", "data-exiting"],
    });
    const tick = () => {
      look();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** What ran since the last call. */
async function takeMenuMotion(page: Page): Promise<number[]> {
  return await page.evaluate(() => {
    const w = window as unknown as { menuMotion: number[] };
    return w.menuMotion.splice(0);
  });
}

test.describe("the account menu's motion", () => {
  test("the account menu's open and close animations are short and cut under reduced motion", async ({
    page,
  }) => {
    await enterShell(page);
    for (const [reducedMotion, longest] of [
      ["no-preference", 150],
      ["reduce", 1],
    ] as const) {
      await page.emulateMedia({ reducedMotion });
      await recordMenuMotion(page);
      await openAccountMenu(page);
      await animationsDone(page);
      const opening = await takeMenuMotion(page);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await frames(page);
      const closing = await takeMenuMotion(page);
      for (const [name, run] of [
        ["open", opening],
        ["close", closing],
      ] as const) {
        expect(run.length, `${reducedMotion}: the ${name} animates`).toBeGreaterThan(0);
        for (const duration of run) {
          expect(duration, `${reducedMotion}: ${name}`).toBeGreaterThan(0);
          expect(duration, `${reducedMotion}: ${name}`).toBeLessThanOrEqual(longest);
        }
      }
      if (reducedMotion === "no-preference")
        expect(Math.max(...opening), "the library's 100 ms").toBe(100);
      await page.reload();
      await afterReload(page);
    }
  });
});

const MENU_ITEMS = ["Light", "Dark", "Match system", "Settings", "Sign out"];
const bearerScreen = (page: Page) => page.getByLabel("Bearer token");
const monthShown = (page: Page) => dateCell(page, FEB.bothTen);

/** The names of the open menu's items, in order, and which one has focus. */
async function menuState(page: Page) {
  const menu = page.getByRole("menu");
  return {
    items: (await menu.locator('[role^="menuitem"]').allTextContents()).map((text) => text.trim()),
    focused: (await menu.locator('[role^="menuitem"]:focus').allTextContents()).map((text) =>
      text.trim(),
    ),
  };
}

test.describe("the account menu's choices", () => {
  test("the account menu holds five choices and works by keyboard", async ({ page }) => {
    const documents: string[] = [];
    await enterShell(page);
    page.on("request", (request) => {
      if (request.resourceType() === "document") documents.push(request.url());
    });
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await openAccountMenu(page);
      await animationsDone(page);
      const menu = page.getByRole("menu");
      expect((await menuState(page)).items, `${width}`).toEqual(MENU_ITEMS);
      const theme = menu.getByRole("group", { name: "Theme" });
      expect(
        (await theme.getByRole("menuitemradio").allTextContents()).map((text) => text.trim()),
      ).toEqual(["Light", "Dark", "Match system"]);
      expect(await checkedTheme(page)).toEqual(["Match system"]);
      expect(
        (await menu.getByRole("menuitem").allTextContents()).map((text) => text.trim()),
      ).toEqual(["Settings", "Sign out"]);
      for (const item of await menu.locator('[role^="menuitem"]').all()) {
        const box = await item.boundingBox();
        expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(accountButton(page)).toBeFocused();
    }

    // Enter, Space and Arrow Down each open it with focus on an item; the arrows move focus
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const key of ["Enter", "Space", "ArrowDown"]) {
      await accountButton(page).focus();
      await page.keyboard.press(key);
      await expect(page.getByRole("menu"), key).toBeVisible();
      const [first] = (await menuState(page)).focused;
      expect(MENU_ITEMS, `${key} focuses an item`).toContain(first);
      await page.keyboard.press("ArrowDown");
      const [next] = (await menuState(page)).focused;
      expect(next, `${key}, then Arrow Down`).not.toBe(first);
      expect(MENU_ITEMS).toContain(next);
      await page.keyboard.press("ArrowUp");
      expect((await menuState(page)).focused, `${key}, then Arrow Up`).toEqual([first]);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(accountButton(page), `${key}: Escape`).toBeFocused();
    }

    /** Opens the menu by keyboard and moves focus to `name`. */
    const focusItem = async (name: string) => {
      await accountButton(page).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("menu")).toBeVisible();
      await expect.poll(async () => (await menuState(page)).focused.length).toBe(1);
      for (let presses = 0; presses < MENU_ITEMS.length; presses++) {
        if ((await menuState(page)).focused[0] === name) return;
        await page.keyboard.press("ArrowDown");
      }
      expect((await menuState(page)).focused).toEqual([name]);
    };

    // Picking Dark closes it with focus on the button; pressing the checked choice keeps it
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    for (const round of ["pick", "press again"]) {
      await focusItem("Dark");
      await page.keyboard.press("Enter");
      await expect(page.getByRole("menu"), round).toHaveCount(0);
      await expect(accountButton(page), round).toBeFocused();
      expect(await shownTheme(page), round).toEqual(themeOf("dark", true));
      await openAccountMenu(page);
      expect(await checkedTheme(page), round).toEqual(["Dark"]);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
    }

    // Settings opens You in the app: no document request, and the pasted bearer survives
    const before = documents.length;
    await focusItem("Settings");
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => url.pathname === "/you");
    await expect(page.getByRole("heading", { level: 1, name: "You" })).toBeVisible();
    expect(await currentNames(placesNav(page))).toEqual(["You"]);
    await expect(accountButton(page), "still signed in").toBeVisible();
    await expect(bearerScreen(page)).toHaveCount(0);
    expect(documents.slice(before), "no document request").toEqual([]);
    // Control: a reload is a document request, and drops the bearer
    await page.reload();
    await expect(bearerScreen(page)).toBeVisible();
    expect(documents.length).toBe(before + 1);
  });
});

test.describe("the theme and the traveler", () => {
  test("the pick belongs to the device: it survives sign-out and a change of traveler", async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await enterShell(page);
    await chooseTheme(page, "Dark");

    // The reload that signs out
    await page.reload();
    await expect(bearerScreen(page)).toBeVisible();
    expect(await shownTheme(page), "the bearer screen, after a reload").toEqual(
      themeOf("dark", true),
    );
    await signIn(page, "another-bearer");
    await settled(page, yearReady(page));
    expect(await shownTheme(page), "another bearer").toEqual(themeOf("dark", true));

    // Sign out from the menu
    await signOutFromMenu(page);
    await expect(bearerScreen(page)).toBeVisible();
    expect(await shownTheme(page), "the bearer screen, after Sign out").toEqual(
      themeOf("dark", true),
    );
    expect(await keptTheme(page)).toBe("dark");

    // Control: Match system, signed out, follows the system
    await signIn(page, "any-bearer");
    await settled(page, yearReady(page));
    await chooseTheme(page, "Match system");
    await signOutFromMenu(page);
    await expect(bearerScreen(page)).toBeVisible();
    expect(await shownTheme(page)).toEqual(themeOf("light", false));
  });

  test("a blocked or full storage leaves the theme menu and sign-out working", async ({
    page,
    context,
  }) => {
    const second = await context.newPage();
    for (const [storage, tab] of [
      ["blocked", page],
      ["full", second],
    ] as const) {
      await tab.addInitScript(STORAGE_SET_UPS[storage]);
      const errors: string[] = [];
      tab.on("pageerror", (error) => errors.push(error.message));
      await tab.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
      await enterShell(tab);
      // Control: this page's local storage really refuses a write
      expect(
        await tab.evaluate(() => {
          try {
            window.localStorage.setItem("probe", "1");
            return "kept";
          } catch {
            return "refused";
          }
        }),
        storage,
      ).toBe("refused");
      for (const pick of SCHEMES) {
        await chooseTheme(tab, PICK_NAMES[pick]);
        expect(await shownTheme(tab), `${storage}: ${pick}`).toEqual(themeOf(pick, true));
        await openAccountMenu(tab);
        expect(await checkedTheme(tab), `${storage}: ${pick}`).toEqual([PICK_NAMES[pick]]);
        await tab.keyboard.press("Escape");
      }
      await chooseTheme(tab, "Match system");
      expect(await shownTheme(tab), storage).toEqual(themeOf("light", false));
      await signOutFromMenu(tab);
      await expect(bearerScreen(tab), storage).toBeVisible();
      expect(errors, storage).toEqual([]);
    }
  });
});

/** A local storage that throws on every use, or one that refuses every write. */
const STORAGE_SET_UPS = {
  blocked: () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The storage is blocked.", "SecurityError");
      },
    });
  },
  full: () => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
      if (this === window.localStorage) {
        throw new DOMException("The storage is full.", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
  },
};

test.describe("sign out from the menu", () => {
  test("the signOut helper opens the menu and really signs out", async ({ page, context }) => {
    const urls = trackApi(context);
    await stubMonths(page);
    for (const menuOpen of [false, true]) {
      await page.goto(MONTH_URL);
      await signIn(page, "any-bearer");
      await settled(page, monthShown(page));
      if (menuOpen) await openAccountMenu(page);
      const from = urls.length;
      await signOutFromMenu(page);
      await expect(bearerScreen(page), `menu open: ${menuOpen}`).toBeVisible();
      expect(new URL(page.url()).href).toBe(new URL(MONTH_URL, page.url()).href);
      await quiet(page);
      await page.waitForTimeout(200);
      expect(since(urls, from), "no request after sign-out").toEqual([]);
      await expect(accountButton(page)).toHaveCount(0);

      await signIn(page, "another-bearer");
      await settled(page, monthShown(page));
      expect(monthRequests(urls.slice(from)), "one month request").toHaveLength(1);
      expect(since(urls, from)).toHaveLength(1);
    }
  });
});

/** A computed style property of one element. */
const styleOf = (target: Locator, property: string) =>
  target.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

/** A new load of the year, signed in by keyboard only: no click on the page since it loaded. */
async function freshPage(page: Page, _first: boolean): Promise<void> {
  await stubMonths(page);
  await page.goto("/");
  await page.getByLabel("Bearer token").fill("any-bearer");
  await page.keyboard.press("Enter");
  await settled(page, yearReady(page));
}

test.describe("the account menu as drawn", () => {
  test("a mouse click on the account button on a fresh page draws no outline around the menu", async ({
    page,
  }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await freshPage(page, width === 1280);
      await accountButton(page).click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await animationsDone(page);
      const drawn = await menu.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          focused: document.activeElement === element,
          focusVisible: element.matches(":focus-visible"),
          outline: `${style.outlineStyle} ${style.outlineWidth}`,
        };
      });
      // The case itself: a mouse open focuses the menu, and the browser matches :focus-visible
      expect(drawn.focused, `${width}: focus is on the menu`).toBe(true);
      expect(drawn.focusVisible, `${width}: the browser reads this focus as visible`).toBe(true);
      expect(
        drawn.outline.startsWith("none ") || drawn.outline.endsWith(" 0px"),
        `${width}: no outline around the menu, read ${drawn.outline}`,
      ).toBe(true);
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
    }
  });

  test("the account button and its menu are drawn as approved in both themes", async ({ page }) => {
    await enterShell(page);
    for (const scheme of SCHEMES) {
      const label = (what: string) => `${scheme}: ${what}`;
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.emulateMedia({ colorScheme: otherScheme(scheme), reducedMotion: "reduce" });
      await chooseTheme(page, PICK_NAMES[scheme]);
      await frames(page);
      const fills: string[] = [];
      for (const [width, where] of [
        [1280, "top bar"],
        [390, "account row"],
      ] as const) {
        await page.setViewportSize({ width, height: 800 });
        await frames(page);
        const button = accountButton(page);
        const shown = await look(button);
        expect(shown.box.height, label(`${where}: button height`)).toBe(44);
        expect(Number.parseFloat(shown.radius), label(`${where}: round`)).toBeGreaterThanOrEqual(
          22,
        );
        expect([shown.gap, shown.paddingLeft], label(`${where}: gap and padding`)).toEqual([
          "6px",
          "6px",
        ]);
        const circle = button.locator('[data-slot="account-circle"]');
        const ring = await look(circle);
        expect([ring.box.width, ring.box.height], label(`${where}: circle`)).toEqual([32, 32]);
        expect(Number.parseFloat(ring.radius)).toBeGreaterThanOrEqual(16);
        const top = where === "top bar";
        expect(ring.background, label(`${where}: circle fill`)).toBe(
          top ? await mixed(page, tokens.bannerInk[scheme], 14) : rgb(tokens.infoTint[scheme]),
        );
        expect(ring.color, label(`${where}: circle icon colour`)).toBe(
          rgb(top ? tokens.bannerInk[scheme] : tokens.info[scheme]),
        );
        fills.push(ring.background);
        expect((await look(circle.locator("svg"))).box.width, label("user icon")).toBe(20);
        const caret = button.locator(":scope > svg");
        await expect(caret).toHaveCount(1);
        expect((await look(caret)).box.width, label("caret")).toBe(16);
        expect(await styleOf(caret, "opacity"), label("caret opacity")).toBe("0.8");
        if (top) expect(shown.color, label("button text")).toBe(rgb(tokens.bannerInk[scheme]));

        // The menu, reopened here
        await openAccountMenu(page);
        const popover = menuPopover(page);
        const menu = await look(popover);
        expect(menu.box.width, label(`${where}: menu width`)).toBe(240);
        expect(menu.paddingLeft, label("menu padding")).toBe("6px");
        expect(menu.background, label("menu fill")).toBe(rgb(tokens.surface[scheme]));
        expect(menu.color, label("menu text")).toBe(rgb(tokens.ink[scheme]));
        const heading = popover.getByText("Theme", { exact: true });
        await expect(heading).toBeVisible();
        const items = popover.locator('[role^="menuitem"]');
        await expect(items).toHaveCount(5);
        // The Theme label's text starts where the items' icons do, as drawn (both padded 10 px)
        const themeLabel = await look(heading);
        const firstIcon = await look(items.first().locator(":scope > svg"));
        expect(themeLabel.paddingLeft, label("Theme label padding")).toBe("10px");
        expect(
          Math.abs(themeLabel.box.x + Number.parseFloat(themeLabel.paddingLeft) - firstIcon.box.x),
          label(
            `Theme label lines up with the icons: ${themeLabel.box.x} + ${themeLabel.paddingLeft} against ${firstIcon.box.x}`,
          ),
        ).toBeLessThanOrEqual(0.5);
        for (const item of await items.all()) {
          const name = (await item.textContent())?.trim() ?? "";
          const drawn = await look(item);
          expect(drawn.box.height, label(`${name} height`)).toBeGreaterThanOrEqual(44);
          expect(drawn.paddingLeft, label(`${name} padding`)).toBe("10px");
          const icon = item.locator(":scope > svg");
          await expect(icon, label(`${name} icon`)).toBeVisible();
          expect((await look(icon)).box.width, label(`${name} icon size`)).toBe(16);
        }
        await page.keyboard.press("Escape");
        await expect(page.getByRole("menu")).toHaveCount(0);
      }
      expect(fills[0], label("the two circles differ")).not.toBe(fills[1]);
    }
  });
});
