import {
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type Request,
  type Route,
  test,
} from "@playwright/test";
import { tokens } from "@whenture/tokens";
import type { TripList } from "../src/api/trips.ts";
import { uuidv7 } from "../src/routes/trips/ids.ts";
import {
  accountButton,
  approveAs,
  chooseTheme,
  cloud,
  openAccountMenu,
  signOut as signOutFromMenu,
  startSignIn,
  type Traveler,
} from "./helpers.ts";
import { tripTravelers } from "./trip-travelers.ts";
import { addStop, exampleTrip, newBooking, newStop, OtherDevice } from "./trips/support.ts";

/*
 * The shell of the cloud build: the places, the trip sections, the coming-later pages, the account
 * menu and the theme. Every scenario signs in as its worker's own trip travelers.
 */

test.use({ viewport: { width: 1280, height: 800 } });

/** Every API request any page of the context attempts, from before the first navigation. */
function trackApi(context: BrowserContext): Request[] {
  const requests: Request[] = [];
  context.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/v1/")) requests.push(request);
  });
  return requests;
}

/** The requests made since `from`, as `METHOD /path?search`. */
function since(requests: readonly Request[], from: number): string[] {
  return requests.slice(from).map((request) => {
    const url = new URL(request.url());
    return `${request.method()} ${url.pathname}${url.search}`;
  });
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

/** Signs in from the sign-in screen and waits for the trips list. */
async function signIn(page: Page, traveler: Traveler): Promise<void> {
  await page.goto("/");
  await startSignIn(page);
  await approveAs(page, traveler);
  await expect(page.getByRole("heading", { level: 1, name: "Your trips" })).toBeVisible();
}

/** A coming-later page of the cloud build, as section 5.12 of the ticket gives it. */
interface Later {
  path: string;
  id: string;
  heading: string;
  text: string;
}

/** Every coming-later page of the cloud build; Prep and Costs for the trip `tripId`. */
function laterPages(tripId: string): Later[] {
  return [
    {
      path: "/when",
      id: "when-later",
      heading: "When",
      text: "The best months to go, from the prices Whenture collects, will show here.",
    },
    {
      path: "/you",
      id: "you-later",
      heading: "You",
      text: "Your profile and travel settings will be here. The theme is in the account menu.",
    },
    {
      path: `/trips/${tripId}/prep`,
      id: "prep-later",
      heading: "Prep",
      text: "A checklist for this trip will be here.",
    },
    {
      path: `/trips/${tripId}/costs`,
      id: "costs-later",
      heading: "Costs",
      text: "What this trip costs will be here.",
    },
  ];
}

/** The page shows exactly its id, heading, title and text, in one main, with focus on its title. */
async function expectLaterPage(page: Page, later: Later): Promise<void> {
  const main = page.getByRole("main");
  await expect(main).toHaveCount(1);
  await expect(main).toHaveAttribute("data-page", later.id);
  await expect(main.getByRole("heading", { level: 1 })).toHaveText(later.heading);
  await expect(main.getByRole("heading", { level: 1 })).toBeFocused();
  await expect(main.locator("[data-slot=empty-title]")).toHaveText("Coming later");
  await expect(main.locator("[data-slot=empty-description]")).toHaveText(later.text);
}

test.describe("the coming-later pages", () => {
  test("the coming-later pages make no request when loaded directly", async ({ page, context }) => {
    const requests = trackApi(context);
    await signIn(page, tripTravelers().everyday);
    const device = new OtherDevice(page);
    const id = await device.create(exampleTrip({ title: "Later trip" }));
    try {
      // The control: the trips list, loaded directly, reads the trips
      let from = requests.length;
      await page.goto("/");
      await settled(page, page.getByRole("heading", { level: 1, name: "Your trips" }));
      expect(since(requests, from).some((line) => line.startsWith("GET /v1/trips"))).toBe(true);

      // Prep and Costs for a real trip and for an id no trip has: nothing reads the trip
      const unknown = laterPages(uuidv7()).slice(2);
      for (const later of [...laterPages(id), ...unknown]) {
        from = requests.length;
        await page.goto(later.path);
        await settled(page, page.getByRole("heading", { level: 1, name: later.heading }));
        await expectLaterPage(page, later);
        expect(since(requests, from), later.path).toEqual(["GET /v1/me"]);
      }
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });

  test("a signed-out deep link returns to its exact address after sign-in", async ({
    browser,
    page,
  }) => {
    const { everyday } = tripTravelers();
    await signIn(page, everyday);
    const device = new OtherDevice(page);
    const trip = exampleTrip({ title: "Deep link trip" });
    const id = await device.create(trip);
    try {
      const links = [
        { path: "/when", shown: (view: Page) => view.locator("[data-page=when-later]") },
        {
          path: `/trips/${id}/costs`,
          shown: (view: Page) => view.locator("[data-page=costs-later]"),
        },
        {
          path: `/trips/${id}?day=2027-10-05#stops`,
          shown: (view: Page) => view.getByRole("heading", { level: 1, name: "Deep link trip" }),
        },
      ];
      for (const { path, shown } of links) {
        const context = await browser.newContext({ serviceWorkers: "block" });
        try {
          const view = await context.newPage();
          await view.goto(new URL(path, cloud.appUrl()).href);
          await expect(view.getByRole("button", { name: "Continue to sign-in" })).toBeVisible();
          await startSignIn(view);
          await approveAs(view, everyday, path);
          await expect(shown(view), path).toBeVisible();
          expect(view.url(), path).toBe(new URL(path, cloud.appUrl()).href);
        } finally {
          await context.close();
        }
      }
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });
});

/** The visible places nav: the top bar's from 768 px, the tab bar's below. */
const placesNav = (page: Page) => page.getByRole("navigation", { name: "Places" });
const sectionsNav = (page: Page) => page.getByRole("navigation", { name: "Trip sections" });
const topBar = (page: Page) => page.locator('[data-shell="top-bar"]');
const tabBar = (page: Page) => page.locator('[data-shell="tab-bar"]');

/** The names of the visible links marked current in a nav. */
async function currentNames(nav: Locator): Promise<string[]> {
  return (await nav.locator('a[aria-current="page"]').allTextContents()).map((text) => text.trim());
}

/** Every running animation and transition on the page has finished. */
async function animationsDone(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))),
  );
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

/** A trip list of `count` made-up trips in place of the real one, for long-list layouts. */
async function stubTripList(page: Page, count: number): Promise<void> {
  await page.route(
    (url) => url.pathname === "/v1/trips",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const list = (await response.json()) as TripList;
      const trips = Array.from({ length: count }, (_, n) => ({
        id: uuidv7(),
        title: `Long list trip ${n + 1}`,
        status: "planning",
        startDate: "2027-04-03",
        endDate: "2027-04-10",
      }));
      await route.fulfill({ response, json: { ...list, trips } });
    },
  );
}

/** Deletes every trip the traveler has, for screens that need an empty list. */
async function deleteAllTrips(device: OtherDevice): Promise<void> {
  for (const { id } of await device.trips()) await device.change(id, { type: "trip.delete" });
}

const WIDTHS = [390, 767, 768, 1280] as const;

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

const CLOUD_PLACES = [
  { name: "When", path: "/when", heading: "When" },
  { name: "Trips", path: "/", heading: "Your trips" },
  { name: "You", path: "/you", heading: "You" },
] as const;

/** A trip with one booking, made through the API for the trip routes. */
async function tripWithBooking(page: Page, title: string) {
  const device = new OtherDevice(page);
  const id = await device.create(exampleTrip({ title }));
  const booking = newBooking(`${title} flight`);
  await device.change(id, newStop(`${title} stop`), booking);
  return { device, id, bookingId: booking.id };
}

test.describe("the places", () => {
  test("the places lead to their addresses and mark where you are", async ({ page, context }) => {
    // 40 settled waits, each with a 500 ms quiet window: 25 s locally and 31 to 33 s on CI
    test.setTimeout(90_000);
    const requests = trackApi(context);
    await signIn(page, tripTravelers().everyday);
    const { device, id, bookingId } = await tripWithBooking(page, "Places trip");
    try {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto("/");
        await settled(page, page.getByRole("heading", { level: 1, name: "Your trips" }));
        const nav = placesNav(page);
        await expect(nav).toHaveCount(1);
        const bar = width >= 768 ? topBar(page) : tabBar(page);
        await expect(bar.getByRole("navigation", { name: "Places" })).toHaveCount(
          width >= 768 ? 1 : 0,
        );
        if (width < 768) await expect(tabBar(page)).toHaveAttribute("aria-label", "Places");
        const links = nav.getByRole("link");
        expect(
          (await links.allTextContents()).map((text) => text.trim()),
          `${width}`,
        ).toEqual(["When", "Trips", "You"]);
        for (const place of CLOUD_PLACES) {
          await expect(nav.getByRole("link", { name: place.name })).toHaveAttribute(
            "href",
            place.path,
          );
        }
        for (const place of CLOUD_PLACES) {
          const from = requests.length;
          await nav.getByRole("link", { name: place.name }).click();
          await expect(page).toHaveURL(new URL(place.path, cloud.appUrl()).href);
          const heading = page.getByRole("heading", { level: 1, name: place.heading });
          await settled(page, heading);
          expect(await currentNames(nav), `${width} ${place.path}`).toEqual([place.name]);
          if (place.path !== "/") {
            // Reached by its place link, a coming-later page makes no request and takes focus
            expect(since(requests, from), `${width} ${place.path}`).toEqual([]);
            await expect(heading).toBeFocused();
          }
        }
      }

      // Every route id names its place, at both bars
      const routes: [string, string][] = [
        ["/", "Trips"],
        ["/trips/new", "Trips"],
        [`/trips/${id}`, "Trips"],
        [`/trips/${id}/edit`, "Trips"],
        [`/trips/${id}/bookings`, "Trips"],
        [`/trips/${id}/bookings/new`, "Trips"],
        [`/trips/${id}/bookings/${bookingId}`, "Trips"],
        [`/trips/${id}/bookings/${bookingId}/edit`, "Trips"],
        [`/trips/${id}/prep`, "Trips"],
        [`/trips/${id}/costs`, "Trips"],
        ["/when", "When"],
        ["/you", "You"],
      ];
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 800 });
        for (const [path, current] of routes) {
          await page.goto(path);
          await settled(page, page.getByRole("main"));
          expect(await currentNames(placesNav(page)), `${width} ${path}`).toEqual([current]);
        }
      }
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });

  test("the current place's own link does nothing at its own address", async ({
    page,
    context,
  }) => {
    const requests = trackApi(context);
    await signIn(page, tripTravelers().everyday);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      for (const place of CLOUD_PLACES) {
        await page.goto(place.path);
        await settled(page, page.getByRole("heading", { level: 1, name: place.heading }));
        const link = placesNav(page).getByRole("link", { name: place.name });
        await expect(link).toHaveAttribute("aria-current", "page");
        await link.focus();
        for (const press of ["click", "Enter"] as const) {
          const label = `${width} ${place.path} ${press}`;
          const before = await snapshot(page);
          const from = requests.length;
          if (press === "click") await link.click();
          else await page.keyboard.press("Enter");
          await frames(page);
          await quiet(page);
          await frames(page);
          expect(await snapshot(page), label).toEqual(before);
          expect(since(requests, from), label).toEqual([]);
        }
      }
    }
  });

  test("an address no route matches marks no place and shows no trip sections", async ({
    page,
  }) => {
    await signIn(page, tripTravelers().everyday);
    const { device, id, bookingId } = await tripWithBooking(page, "Nowhere trip");
    try {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 800 });
        for (const path of [
          "/some/page",
          `/trips/${id}/nope`,
          `/trips/${id}/bookings/${bookingId}/nope`,
        ]) {
          await page.goto(path);
          await settled(page, page.getByRole("heading", { level: 1, name: "Page not found" }));
          await expect(placesNav(page)).toHaveCount(1);
          expect(await currentNames(placesNav(page)), `${width} ${path}`).toEqual([]);
          await expect(sectionsNav(page), `${width} ${path}`).toHaveCount(0);
        }
      }
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });
});

test.describe("the trip sections", () => {
  test("the trip sections link to their own addresses and show only there", async ({
    page,
    context,
  }) => {
    const requests = trackApi(context);
    await signIn(page, tripTravelers().everyday);
    const { device, id, bookingId } = await tripWithBooking(page, "Sections trip");
    const sections = [
      { name: "Plan", path: `/trips/${id}`, heading: "Sections trip" },
      { name: "Bookings", path: `/trips/${id}/bookings`, heading: "All bookings" },
      { name: "Prep", path: `/trips/${id}/prep`, heading: "Prep" },
      { name: "Costs", path: `/trips/${id}/costs`, heading: "Costs" },
    ];
    try {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 800 });
        for (const section of sections) {
          await page.goto(section.path);
          await settled(page, page.getByRole("main"));
          const nav = sectionsNav(page);
          await expect(nav).toHaveCount(1);
          const links = nav.getByRole("link");
          expect((await links.allTextContents()).map((text) => text.trim())).toEqual([
            "Plan",
            "Bookings",
            "Prep",
            "Costs",
          ]);
          for (const other of sections)
            await expect(nav.getByRole("link", { name: other.name })).toHaveAttribute(
              "href",
              other.path,
            );
          expect(await currentNames(nav), `${width} ${section.path}`).toEqual([section.name]);
        }
        for (const path of [
          "/trips/new",
          `/trips/${id}/edit`,
          `/trips/${id}/bookings/new`,
          `/trips/${id}/bookings/${bookingId}`,
          `/trips/${id}/bookings/${bookingId}/edit`,
        ]) {
          await page.goto(path);
          await settled(page, page.getByRole("main"));
          await expect(sectionsNav(page), `${width} ${path}`).toHaveCount(0);
        }
      }

      // Each section link, in turn, from the plan and back to it
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`/trips/${id}`);
      await settled(page, page.getByRole("heading", { level: 1, name: "Sections trip" }));
      for (const section of [...sections.slice(1), sections[0]]) {
        if (!section) continue;
        const from = requests.length;
        await sectionsNav(page).getByRole("link", { name: section.name }).click();
        await expect(page).toHaveURL(new URL(section.path, cloud.appUrl()).href);
        const heading = page.getByRole("main").getByRole("heading", { level: 1 });
        await settled(page, heading);
        await expect(heading).toHaveText(section.heading);
        await expect(heading, section.name).toBeFocused();
        if (section.name === "Prep" || section.name === "Costs")
          expect(since(requests, from), section.name).toEqual([]);
      }
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });

  test("the Bookings section and All bookings make the same reads, and so do the Plan section and Trip plan", async ({
    page,
    context,
  }) => {
    const requests = trackApi(context);
    await signIn(page, tripTravelers().everyday);
    const { device, id } = await tripWithBooking(page, "Reads trip");
    const reads = async (start: string, link: () => Locator, landing: string, ready: Locator) => {
      await page.goto(start);
      await settled(page, page.getByRole("main").getByRole("heading", { level: 1 }));
      const from = requests.length;
      await link().click();
      await expect(page).toHaveURL(new URL(landing, cloud.appUrl()).href);
      await settled(page, ready);
      return since(requests, from).sort();
    };
    try {
      const plan = `/trips/${id}?day=2027-10-05`;
      const bookings = `/trips/${id}/bookings`;
      const bookingCard = page.getByTestId("booking");
      const viaSection = await reads(
        plan,
        () => sectionsNav(page).getByRole("link", { name: "Bookings" }),
        bookings,
        bookingCard,
      );
      const viaLink = await reads(
        plan,
        () => page.getByRole("main").getByRole("link", { name: "All bookings" }),
        bookings,
        bookingCard,
      );
      expect(viaSection.length).toBeGreaterThan(0);
      expect(viaSection).toEqual(viaLink);

      const title = page.getByRole("main").getByRole("heading", { level: 1, name: "Reads trip" });
      const toPlanSection = await reads(
        bookings,
        () => sectionsNav(page).getByRole("link", { name: "Plan" }),
        `/trips/${id}`,
        title,
      );
      const toPlanLink = await reads(
        bookings,
        () => page.getByRole("main").getByRole("link", { name: "Trip plan" }),
        `/trips/${id}`,
        title,
      );
      expect(toPlanSection.length).toBeGreaterThan(0);
      expect(toPlanSection).toEqual(toPlanLink);
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });
});

/**
 * A trip with `count` stops on its second day, for a plan taller than a phone. A short trip has
 * three days, so its day strip fits a phone and nothing in it starts half hidden.
 */
async function tripWithStops(page: Page, title: string, count: number, short = false) {
  const device = new OtherDevice(page);
  const three = {
    endDate: "2027-10-06",
    cities: [
      {
        id: uuidv7(),
        name: "Tokyo",
        tz: "Asia/Tokyo",
        startDate: "2027-10-04",
        endDate: "2027-10-06",
      },
    ],
  };
  const id = await device.create(exampleTrip({ title, ...(short ? three : {}) }));
  await device.change(
    id,
    ...Array.from({ length: count }, (_, n) => newStop(`${title} stop ${count - n}`)),
  );
  return { device, id, plan: `/trips/${id}?day=2027-10-05` };
}

test.describe("nothing under a bar", () => {
  test("the phone tab bar's height sets the page padding, the scroll padding and the status offset", async ({
    page,
  }) => {
    await signIn(page, tripTravelers().everyday);
    const { device, id, plan } = await tripWithStops(page, "Inset trip", 1);
    try {
      await page.setViewportSize({ width: 390, height: 800 });
      await page.goto(plan);
      await settled(page, page.getByRole("heading", { level: 1, name: "Inset trip" }));
      for (const inset of [0, 34]) {
        await page.evaluate(
          (value) =>
            document.documentElement.style.setProperty("--shell-safe-bottom", `${value}px`),
          inset,
        );
        await frames(page);
        const sizes = await page.evaluate(() => {
          const bar = document.querySelector('[data-shell="tab-bar"]')?.getBoundingClientRect();
          const container = document.querySelector('[data-shell="page"]');
          const status = [...document.querySelectorAll('[role="status"]')].find(
            (element) => getComputedStyle(element).position === "fixed",
          );
          return {
            bar: bar?.height ?? 0,
            barBottom: bar ? window.innerHeight - bar.bottom : -1,
            padding: container ? getComputedStyle(container).paddingBottom : "",
            scroll: getComputedStyle(document.documentElement).scrollPaddingBottom,
            status: status ? window.innerHeight - status.getBoundingClientRect().bottom : -1,
          };
        });
        expect(sizes, `inset ${inset}`).toEqual({
          bar: 65 + inset,
          barBottom: 0,
          padding: `${65 + inset + 24}px`,
          scroll: `${65 + inset}px`,
          status: 65 + inset + 12,
        });
      }
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });

  test("nothing on a page sits under the phone tab bar", async ({ page }) => {
    await signIn(page, tripTravelers().everyday);
    const { device, id, plan } = await tripWithStops(page, "Long plan trip", 8);
    try {
      await stubTripList(page, 12);
      await page.setViewportSize({ width: 390, height: 600 });
      for (const [path, ready] of [
        ["/", page.getByRole("heading", { level: 1, name: "Your trips" })],
        ["/trips/new", page.getByLabel("Title")],
        [plan, page.getByTestId("stop").first()],
      ] as const) {
        await page.goto(path);
        await settled(page, ready);
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await frames(page);
        const place = await page.evaluate(() => {
          const main = document.querySelector("main");
          const controls = main
            ? [...main.querySelectorAll("a[href], button, input, select, textarea")].filter(
                (element) => element.checkVisibility({ visibilityProperty: true }),
              )
            : [];
          const last = controls.at(-1)?.getBoundingClientRect();
          const bar = document.querySelector('[data-shell="tab-bar"]')?.getBoundingClientRect();
          return { last: last?.bottom ?? null, bar: bar?.top ?? null, scrolled: window.scrollY };
        });
        expect(place.last, path).not.toBeNull();
        expect(place.scrolled, `${path}: taller than the phone`).toBeGreaterThan(0);
        expect(place.last ?? Number.POSITIVE_INFINITY, path).toBeLessThanOrEqual(place.bar ?? 0);
      }
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });

  test("keyboard focus is never left under a bar", async ({ page }) => {
    await signIn(page, tripTravelers().everyday);
    // The plan's day strip scrolls only itself, and Chromium leaves a day chip that is partly in
    // view where it is when it takes focus, so the walk uses a trip whose days all fit a phone.
    const { device, id, plan } = await tripWithStops(page, "Walk trip", 8, true);
    try {
      await stubTripList(page, 12);
      for (const [path, ready] of [
        ["/", page.getByRole("heading", { level: 1, name: "Your trips" })],
        ["/trips/new", page.getByLabel("Title")],
        [plan, page.getByTestId("stop").first()],
      ] as const) {
        // A phone: down to the tab bar, then back to the top
        await page.setViewportSize({ width: 390, height: 600 });
        await page.goto(path);
        await settled(page, ready);
        await toTop(page);
        const count = await countTabbables(page);
        expect(count, path).toBeGreaterThanOrEqual(5);
        expect(await walk(page, "Tab", "tab-bar", `${path} 390 Tab`)).toBe(count);
        expect(await walk(page, "Shift+Tab", "tab-bar", `${path} 390 Shift+Tab`)).toBe(count);

        // A desktop: from the end back up to the top bar
        await page.setViewportSize({ width: 1280, height: 600 });
        await page.goto(path);
        await settled(page, ready);
        await toEnd(page);
        const wide = await countTabbables(page);
        expect(wide, path).toBeGreaterThanOrEqual(5);
        expect(await walk(page, "Shift+Tab", "top-bar", `${path} 1280 Shift+Tab`)).toBe(wide);
      }
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });

  test("the status message, the sheets and the menu sit above the bars", async ({ page }) => {
    await signIn(page, tripTravelers().everyday);
    const { device, id, plan } = await tripWithStops(page, "Layers trip", 1);
    try {
      // The stop sheet covers the tab bar, and gives it back when it closes
      await page.setViewportSize({ width: 390, height: 800 });
      await page.goto(plan);
      await settled(page, page.getByTestId("stop").first());
      const centre = await tabBar(page).evaluate((bar) => {
        const box = bar.getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      });
      await page.getByRole("button", { name: "Add stop" }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByLabel("Title")).toBeVisible();
      await animationsDone(page);
      const layers = await page.evaluate(({ x, y }) => {
        const panel = document.querySelector('[role="dialog"]');
        const top = panel?.getBoundingClientRect().top ?? 0;
        const below = document.elementFromPoint(x, y);
        const above = document.elementFromPoint(x, top / 2);
        return {
          belowInPanel: panel?.contains(below) ?? false,
          aboveInPanel: panel?.contains(above) ?? true,
          aboveIsBackdrop: above?.closest(".react-aria-ModalOverlay, [data-rac]") !== null,
          aboveInTabBar: above?.closest('[data-shell="tab-bar"]') !== null,
          panelTop: top,
        };
      }, centre);
      expect(layers.panelTop).toBeGreaterThan(0);
      expect(layers.belowInPanel, "the tab bar's centre is the sheet's").toBe(true);
      expect(layers.aboveInPanel, "above the panel is the backdrop").toBe(false);
      expect(layers.aboveInTabBar).toBe(false);
      expect(layers.aboveIsBackdrop).toBe(true);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await animationsDone(page);
      expect(
        await page.evaluate(
          ({ x, y }) =>
            document.elementFromPoint(x, y)?.closest('[data-shell="tab-bar"] a') !== null,
          centre,
        ),
        "the tab bar's centre is a tab again",
      ).toBe(true);

      // A short phone: moving through the open sheet never scrolls the page
      await page.setViewportSize({ width: 390, height: 380 });
      await page.getByRole("button", { name: "Add stop" }).click();
      await expect(dialog.getByLabel("Title")).toBeFocused();
      const scrollY = await page.evaluate(() => window.scrollY);
      for (let presses = 0; presses < 8; presses++) {
        await page.keyboard.press("Tab");
        await frames(page);
        expect(await page.evaluate(() => window.scrollY), `sheet, Tab ${presses + 1}`).toBe(
          scrollY,
        );
      }
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      // The account menu covers the tab bar on a short phone, and gives it back after Escape
      await page.setViewportSize({ width: 390, height: 380 });
      await frames(page);
      await openAccountMenu(page);
      await animationsDone(page);
      const meeting = await page.evaluate(() => {
        const menu = document
          .querySelector('[data-slot="dropdown-menu-content"]')
          ?.getBoundingClientRect();
        const bar = document.querySelector('[data-shell="tab-bar"]')?.getBoundingClientRect();
        if (!menu || !bar) return { boxes: "missing", point: null, inMenu: false };
        const left = Math.max(menu.left, bar.left);
        const right = Math.min(menu.right, bar.right);
        const top = Math.max(menu.top, bar.top);
        const bottom = Math.min(menu.bottom, bar.bottom);
        const boxes = `menu ${menu.top} to ${menu.bottom}, tab bar ${bar.top} to ${bar.bottom}`;
        if (right <= left || bottom <= top) return { boxes, point: null, inMenu: false };
        const point = { x: (left + right) / 2, y: (top + bottom) / 2 };
        const hit = document.elementFromPoint(point.x, point.y);
        return {
          boxes,
          point,
          inMenu: hit?.closest('[data-slot="dropdown-menu-content"]') !== null,
        };
      });
      expect(meeting.point, `the menu and the tab bar meet: ${meeting.boxes}`).not.toBeNull();
      expect(meeting.inMenu, "the meeting point is the menu's").toBe(true);
      const menuScroll = await page.evaluate(() => window.scrollY);
      for (let presses = 0; presses < 6; presses++) {
        await page.keyboard.press("ArrowDown");
        await frames(page);
        await expect(page.getByRole("menu").locator(":focus")).toHaveCount(1);
        expect(await page.evaluate(() => window.scrollY), `menu, ArrowDown ${presses + 1}`).toBe(
          menuScroll,
        );
      }
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await animationsDone(page);
      expect(
        await page.evaluate(
          (point) =>
            point !== null &&
            document.elementFromPoint(point.x, point.y)?.closest('[data-shell="tab-bar"]') !== null,
          meeting.point,
        ),
        "the meeting point is the tab bar's again",
      ).toBe(true);

      // The plan's status message: above the tab bar on a phone, 24 px up on a desktop
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto(plan);
        await settled(page, page.getByTestId("stop").first());
        await page.clock.install();
        const title = `Layers added ${width}`;
        await addStop(page, { title });
        const message = page.getByText(`Added ${title}`);
        await expect(message).toBeVisible();
        const place = await message.evaluate((element) => {
          const bar = document.querySelector('[data-shell="tab-bar"]')?.getBoundingClientRect();
          return {
            bottom: window.innerHeight - element.getBoundingClientRect().bottom,
            barTop: bar && bar.height > 0 ? window.innerHeight - bar.top : 0,
          };
        });
        if (width === 390) expect(place.bottom).toBeGreaterThanOrEqual(place.barTop);
        else expect(place.bottom).toBe(24);
      }
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });

  test("the shell adds no main landmark", async ({ page }) => {
    await signIn(page, tripTravelers().everyday);
    const { device, id, bookingId } = await tripWithBooking(page, "Landmarks trip");
    try {
      for (const [path, mains] of [
        ["/", 1],
        ["/trips/new", 1],
        [`/trips/${id}`, 1],
        [`/trips/${id}/bookings`, 1],
        [`/trips/${id}/bookings/${bookingId}`, 1],
        [`/trips/${id}/prep`, 1],
        [`/trips/${id}/costs`, 1],
        ["/when", 1],
        ["/you", 1],
        ["/some/page", 0],
      ] as const) {
        await page.goto(path);
        await settled(page, page.getByRole("heading", { level: 1 }).first());
        const found = await page.evaluate(() =>
          [...document.querySelectorAll("main, [role=main]")].map(
            (main) => main.closest('[data-shell="page"]') !== null,
          ),
        );
        expect(found, path).toEqual(Array.from({ length: mains }, () => true));
      }
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });
});

test.describe("New trip", () => {
  test("there is exactly one New trip on the trips list at each width", async ({ page }) => {
    await signIn(page, tripTravelers().everyday);
    const device = new OtherDevice(page);
    await deleteAllTrips(device);
    const newTrip = page.getByRole("link", { name: "New trip", exact: true });
    try {
      for (const withTrip of [false, true]) {
        if (withTrip) await device.create(exampleTrip({ title: "One trip" }));
        for (const width of WIDTHS) {
          const label = `${withTrip ? "one trip" : "empty"}, ${width}`;
          await page.setViewportSize({ width, height: 800 });
          await page.goto("/");
          await settled(page, page.getByRole("heading", { level: 1, name: "Your trips" }));
          await expect(
            withTrip ? page.getByText("One trip") : page.getByTestId("trips-empty"),
          ).toBeVisible();
          await expect(newTrip, label).toHaveCount(1);
          await expect(
            page.getByRole("link", { name: "New trip", exact: true, includeHidden: true }),
          ).toHaveCount(2);
          const owner = width >= 768 ? topBar(page) : page.getByRole("main");
          await expect(
            owner.getByRole("link", { name: "New trip", exact: true }),
            label,
          ).toHaveCount(1);

          // One full Tab pass meets it once
          await toTop(page);
          let met = 0;
          for (let presses = 0; presses < 60; presses++) {
            await page.keyboard.press("Tab");
            const name = await page.evaluate(
              () => document.activeElement?.textContent?.trim() ?? "",
            );
            const inBody = await page.evaluate(() => document.activeElement === document.body);
            if (inBody && presses > 0) break;
            if (name === "New trip") met++;
          }
          expect(met, label).toBe(1);

          await newTrip.focus();
          await page.keyboard.press("Enter");
          await expect(page, label).toHaveURL(new URL("/trips/new", cloud.appUrl()).href);
          await page.goBack();
          await settled(page, page.getByRole("heading", { level: 1, name: "Your trips" }));
          await newTrip.click();
          await expect(page, label).toHaveURL(new URL("/trips/new", cloud.appUrl()).href);
        }
      }

      // Elsewhere: the top bar's alone from 768 px, none on a phone
      const id = (await device.trips())[0]?.id ?? "";
      const booking = newBooking("New trip flight");
      await device.change(id, booking);
      for (const path of [
        "/when",
        "/you",
        `/trips/${id}`,
        `/trips/${id}/bookings`,
        `/trips/${id}/prep`,
        `/trips/${id}/costs`,
        `/trips/${id}/bookings/${booking.id}`,
        "/some/page",
      ]) {
        for (const [width, count] of [
          [1280, 1],
          [390, 0],
        ] as const) {
          await page.setViewportSize({ width, height: 800 });
          await page.goto(path);
          await settled(page, page.getByRole("heading", { level: 1 }).first());
          await expect(newTrip, `${path} ${width}`).toHaveCount(count);
        }
      }
    } finally {
      await deleteAllTrips(device);
    }
  });
});
test.describe("changing place", () => {
  test("changing place or trip section plays no shell animation and starts at the top", async ({
    page,
  }) => {
    await signIn(page, tripTravelers().everyday);
    const { device, id, plan } = await tripWithStops(page, "Motion trip", 8);
    await device.change(
      id,
      ...Array.from({ length: 10 }, (_, n) => newBooking(`Motion flight ${n + 1}`)),
    );
    try {
      await stubTripList(page, 12);
      await page.setViewportSize({ width: 390, height: 600 });
      const taller = async (label: string) =>
        expect(
          await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight),
          `${label} is taller than the phone`,
        ).toBeGreaterThan(0);
      const scrollDown = async () => {
        await page.evaluate(() => window.scrollTo(0, 400));
        await frames(page);
        expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      };

      // The plan, scrolled: Trips opens the trips list at the top
      await page.goto(plan);
      await settled(page, page.getByTestId("stop").first());
      await taller("the plan");
      expect(await shellTransitions(page)).toEqual([]);
      await scrollDown();
      await recordShellMotion(page);
      await clickAt(page, tabBar(page).getByRole("link", { name: "Trips" }));
      const list = page.getByRole("heading", { level: 1, name: "Your trips" });
      await expect(list).toBeVisible();
      await frames(page);
      expect(await shellMotion(page), "Trips").toEqual([]);
      expect(await page.evaluate(() => window.scrollY), "the list starts at the top").toBe(0);
      await expect(page.getByText("Long list trip 12")).toBeVisible();
      await taller("the list");
      expect(await shellTransitions(page)).toEqual([]);

      // The plan, scrolled: the Bookings section opens bookings at the top
      await page.goto(plan);
      await settled(page, page.getByTestId("stop").first());
      await scrollDown();
      await recordShellMotion(page);
      const bookingsLink = sectionsNav(page).getByRole("link", { name: "Bookings" });
      await bookingsLink.evaluate((link) => (link as HTMLElement).focus({ preventScroll: true }));
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: "All bookings" })).toBeVisible();
      await frames(page);
      expect(await shellMotion(page), "Bookings").toEqual([]);
      expect(await page.evaluate(() => window.scrollY), "bookings start at the top").toBe(0);
      await expect(page.getByTestId("booking")).toHaveCount(10);
      await taller("bookings");

      // Bookings, scrolled: the Plan section opens the plan at the top
      await scrollDown();
      await recordShellMotion(page);
      const planLink = sectionsNav(page).getByRole("link", { name: "Plan" });
      await planLink.evaluate((link) => (link as HTMLElement).focus({ preventScroll: true }));
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: "Motion trip" })).toBeVisible();
      await frames(page);
      expect(await shellMotion(page), "Plan").toEqual([]);
      expect(await page.evaluate(() => window.scrollY), "the plan starts at the top").toBe(0);
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });

  test("a place change answers within 400 ms while the next page's read is held", async ({
    page,
  }) => {
    await signIn(page, tripTravelers().everyday);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/you");
      await settled(page, page.getByRole("heading", { level: 1, name: "You" }));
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
      const isTrips = (url: URL) => url.pathname === "/v1/trips";
      await page.route(isTrips, hold);
      const trips = placesNav(page).getByRole("link", { name: "Trips" });
      await watchAnswer(page, "Trips", '[data-shell="page"] main p', "Loading your trips");
      await trips.click();
      await expect
        .poll(() => seen, `${width}: the read reaches the hold`)
        .toEqual(["GET /v1/trips"]);
      await expect
        .poll(() => answerTime(page), `${width}: current and loading within 400 ms`)
        .toBeLessThanOrEqual(400);
      expect(seen, `${width}: the read is still held`).toEqual(["GET /v1/trips"]);
      await expect(trips).toHaveAttribute("aria-current", "page");
      await expect(page.getByText("Loading your trips")).toBeVisible();
      release();
      await settled(page, page.getByRole("heading", { level: 1, name: "Your trips" }));
      await page.unroute(isTrips, hold);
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

/** The trip sections at 1280 and 390 px, as section 5.11 draws them, with Plan current. */
async function expectSections(page: Page, scheme: Scheme): Promise<void> {
  const label = (what: string) => `${scheme}: ${what}`;
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await frames(page);
    const nav = sectionsNav(page);
    const track = await look(nav);
    expect(track.background, label("track")).toBe(rgb(tokens.surfaceSunken[scheme]));
    expect(track.box.height, label("track height")).toBe(44);
    const plan = nav.getByRole("link", { name: "Plan" });
    const planBox = (await look(plan)).box;
    const pill = await look(plan.locator("[data-pill]"));
    expect(pill.background, label("current pill")).toBe(
      rgb(scheme === "light" ? tokens.surface.light : tokens.surfaceHover.dark),
    );
    expect(pill.background).not.toBe(track.background);
    expect(
      [pill.box.x - planBox.x, pill.box.y - planBox.y, planBox.width - pill.box.width],
      label("pill 4 px in"),
    ).toEqual([4, 4, 8]);
    expect((await look(plan)).color, label("current section")).toBe(rgb(tokens.ink[scheme]));
    for (const name of ["Bookings", "Prep", "Costs"]) {
      const link = await look(nav.getByRole("link", { name }));
      expect(link.color, label(name)).toBe(
        rgb(scheme === "light" ? tokens.inkDim.light : tokens.inkMuted.dark),
      );
      expect(link.box.height, label(`${name} height`)).toBe(44);
      expect(link.fontSize).toBe("15px");
      if (width >= 768) expect(link.paddingLeft, label(`${name} padding`)).toBe("20px");
      else expect(link.box.width, label(`${name} column`)).toBeCloseTo(track.box.width / 4, 0);
    }
  }
}

test.describe("the bars as drawn", () => {
  test("the top bar shows from 768 px and the tab bar below it, as drawn, in both themes", async ({
    page,
  }) => {
    await signIn(page, tripTravelers().everyday);
    const { device, id, plan } = await tripWithStops(page, "Drawn trip", 1);
    try {
      await page.goto(plan);
      await settled(page, page.getByTestId("stop").first());
      for (const scheme of SCHEMES) {
        await applyScheme(page, scheme);
        await expectBars(page, scheme, "Trips", ["When", "You"], true);
        await expectSections(page, scheme);
      }
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });
});

const accountRow = (page: Page) => page.locator('[data-shell="account-row"]');

/** Signs in as the worker's everyday traveler and waits for the trips list. */
async function enterShell(page: Page): Promise<void> {
  await signIn(page, tripTravelers().everyday);
}

/** A reload keeps the session: the trips list shows again. */
async function afterReload(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { level: 1, name: "Your trips" })).toBeVisible();
}

test.describe("the account menu", () => {
  test("the account button shows only when signed in", async ({ page }) => {
    const anyAccountButton = page.getByRole("button", {
      name: "Account and settings",
      exact: true,
      includeHidden: true,
    });
    await page.goto("/");
    await expect(page.getByRole("button", { name: "Continue to sign-in" })).toBeVisible();
    await expect(anyAccountButton).toHaveCount(0);
    await expect(accountButton(page)).toHaveCount(0);

    await startSignIn(page);
    await approveAs(page, tripTravelers().everyday);
    await expect(page.getByRole("heading", { level: 1, name: "Your trips" })).toBeVisible();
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
const signOutItem = (page: Page) => page.getByRole("menuitem", { name: "Sign out", exact: true });
const signInScreen = (page: Page) => page.getByRole("button", { name: "Continue to sign-in" });
const isSignOut = (request: Request) => new URL(request.url()).pathname === "/v1/auth/sign-out";

/** Exactly one Sign out shows in the open menu, and it can be pressed. */
async function expectSignOutEnabled(page: Page, label: string): Promise<void> {
  const item = signOutItem(page);
  await expect(item, `${label}: one Sign out`).toHaveCount(1);
  await expect(item, `${label}: Sign out shows`).toBeVisible();
  await expect(item, `${label}: Sign out is enabled`).toBeEnabled();
}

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

    // Settings opens You, in the app
    const before = documents.length;
    await focusItem("Settings");
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => url.pathname === "/you");
    await expect(page.getByRole("heading", { level: 1, name: "You" })).toBeVisible();
    expect(await currentNames(placesNav(page))).toEqual(["You"]);
    await expect(accountButton(page)).toBeVisible();
    expect(documents.slice(before), "no document request").toEqual([]);
    // Control: a reload is a document request
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "You" })).toBeVisible();
    expect(documents.length).toBe(before + 1);
  });
});

test.describe("the theme and the traveler", () => {
  test("the pick belongs to the device: it survives sign-out and a change of traveler", async ({
    page,
  }) => {
    const { everyday, fresh } = tripTravelers();
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await enterShell(page);
    await chooseTheme(page, "Dark");
    await signOutFromMenu(page);
    await expect(signInScreen(page)).toBeVisible();
    expect(await shownTheme(page), "the sign-in screen").toEqual(themeOf("dark", true));
    expect(await keptTheme(page)).toBe("dark");

    await startSignIn(page);
    await approveAs(page, fresh);
    await expect(page.getByRole("heading", { level: 1, name: "Your trips" })).toBeVisible();
    expect(await shownTheme(page), fresh.name).toEqual(themeOf("dark", true));
    await openAccountMenu(page);
    expect(await checkedTheme(page)).toEqual(["Dark"]);
    await page.keyboard.press("Escape");

    // Control: Match system, signed out and back as the first traveler, follows the system
    await chooseTheme(page, "Match system");
    await signOutFromMenu(page);
    await expect(signInScreen(page)).toBeVisible();
    expect(await shownTheme(page)).toEqual(themeOf("light", false));
    await startSignIn(page);
    await approveAs(page, everyday);
    await expect(page.getByRole("heading", { level: 1, name: "Your trips" })).toBeVisible();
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
      const request = tab.waitForRequest(isSignOut);
      await signOutFromMenu(tab);
      expect((await (await request).response())?.status(), storage).toBe(204);
      await expect(signInScreen(tab), storage).toBeVisible();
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

/** Holds every request `route` matches until `release` is called; then lets them through. */
function hold() {
  const gate = Promise.withResolvers<void>();
  return {
    release: () => gate.resolve(),
    handler: async (route: Route) => {
      await gate.promise;
      await route.continue();
    },
  };
}

/** Records when the page saw its last click and when "Signing out" first showed, in page time. */
async function watchSigningOut(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { clickedAt?: number; signingOutAt?: number | undefined };
    document.addEventListener(
      "click",
      () => {
        w.clickedAt = performance.now();
        w.signingOutAt = undefined;
      },
      true,
    );
    new MutationObserver(() => {
      if (w.signingOutAt !== undefined) return;
      const status = [...document.querySelectorAll('[role="status"]')].find(
        (element) => element.textContent?.trim() === "Signing out",
      );
      if (status) w.signingOutAt = performance.now();
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
}

const signingOutAfter = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { clickedAt?: number; signingOutAt?: number | undefined };
    return w.clickedAt !== undefined && w.signingOutAt !== undefined
      ? w.signingOutAt - w.clickedAt
      : null;
  });

test.describe("sign out from the menu", () => {
  test("the signOut helper opens the menu and really signs out", async ({ page, context }) => {
    const requests = trackApi(context);
    for (const menuOpen of [false, true]) {
      await enterShell(page);
      if (menuOpen) await openAccountMenu(page);
      const from = requests.length;
      await signOutFromMenu(page);
      await expect(signInScreen(page)).toBeVisible();
      const signOuts = requests.slice(from).filter(isSignOut);
      expect(
        signOuts.map((request) => request.method()),
        `menu open: ${menuOpen}`,
      ).toEqual(["POST"]);
      const [request] = signOuts as [Request];
      expect((await request.allHeaders()).origin).toBe(cloud.appUrl());
      expect((await request.response())?.status()).toBe(204);
      await page.reload();
      await expect(signInScreen(page)).toBeVisible();
      await expect(accountButton(page)).toHaveCount(0);
    }
  });

  test("while a sign-out is in flight the menu's Sign out is disabled and sends nothing", async ({
    page,
    context,
  }) => {
    const requests = trackApi(context);
    await enterShell(page);
    const held = hold();
    await page.route("**/v1/auth/sign-out", held.handler);
    await watchSigningOut(page);
    const from = requests.length;
    await openAccountMenu(page);
    await signOutItem(page).click();
    await expect(page.getByRole("status").filter({ hasText: "Signing out" })).toBeVisible();
    const shownAfter = await signingOutAfter(page);
    expect(shownAfter, "Signing out shows").not.toBeNull();
    expect(shownAfter ?? Number.POSITIVE_INFINITY, "within 400 ms").toBeLessThanOrEqual(400);

    await openAccountMenu(page);
    await expect(signOutItem(page)).toHaveAttribute("aria-disabled", "true");
    await signOutItem(page).click({ force: true });
    await page.waitForTimeout(500);
    expect(requests.slice(from).filter(isSignOut), "one request only").toHaveLength(1);
    // A forced click on a disabled item leaves focus outside the menu: Escape from the menu
    await page.getByRole("menu").focus();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    held.release();
    await expect(signInScreen(page)).toBeVisible();
    expect(requests.slice(from).filter(isSignOut)).toHaveLength(1);
  });

  test("a refused sign-out leaves Sign out enabled and a same-page retry signs out", async ({
    page,
    context,
  }) => {
    const requests = trackApi(context);
    await enterShell(page);
    const retry = hold();
    let answered = 0;
    await page.route("**/v1/auth/sign-out", async (route) => {
      if (answered++ === 0) {
        await route.fulfill({ status: 500, contentType: "application/problem+json", body: "{}" });
        return;
      }
      await retry.handler(route);
    });
    const alert = page.getByRole("alert");
    const from = requests.length;
    await signOutFromMenu(page);
    await expect(alert).toHaveText("Sign-out couldn't be confirmed. Try again.");
    await openAccountMenu(page);
    await expectSignOutEnabled(page, "after the refused sign-out");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await page.waitForTimeout(300);
    await expect(alert, "the alert stays until the retry").toBeVisible();
    expect(page.url()).toBe(`${cloud.appUrl()}/`);

    await signOutFromMenu(page);
    await expect(page.getByRole("status").filter({ hasText: "Signing out" })).toBeVisible();
    await expect(alert, "the retry clears it").toHaveCount(0);
    retry.release();
    await expect(signInScreen(page)).toBeVisible();
    const signOuts = requests.slice(from).filter(isSignOut);
    expect(signOuts).toHaveLength(2);
    expect((await signOuts[1]?.response())?.status()).toBe(204);
  });

  test("a refused sign-out keeps the session and the drafts until a confirmed retry", async ({
    page,
  }) => {
    const title = page.getByLabel("Title");
    await enterShell(page);
    await page.goto("/trips/new");
    await title.fill("Refused trip draft");
    await expect
      .poll(() => page.evaluate(() => JSON.stringify({ ...window.sessionStorage })))
      .toContain("Refused trip draft");
    await page.route("**/v1/auth/sign-out", (route) =>
      route.fulfill({ status: 500, contentType: "application/problem+json", body: "{}" }),
    );
    await signOutFromMenu(page);
    // The new-trip form has a status alert of its own, empty: this is the shell's message
    await expect(page.getByRole("alert").filter({ hasText: "Sign-out" })).toHaveText(
      "Sign-out couldn't be confirmed. Try again.",
    );
    await page.unrouteAll();

    expect((await page.request.get("/v1/me")).status(), "the session is still there").toBe(200);
    await page.goto("/");
    await afterReload(page);
    await page.goto("/trips/new");
    await expect(title, "the draft is still offered").toHaveValue("Refused trip draft");
    await expect(page.getByText("Restored what you typed")).toBeVisible();

    await signOutFromMenu(page);
    await expect(signInScreen(page)).toBeVisible();
    expect((await page.request.get("/v1/me")).status(), "now it has ended").toBe(401);
    // Signed in again, back on the form: nothing is offered
    await startSignIn(page);
    await approveAs(page, tripTravelers().everyday, "/trips/new");
    await expect(title).toBeVisible();
    await expect(title, "the confirmed sign-out forgot it").toHaveValue("");
    await expect(page.getByText("Restored what you typed")).toHaveCount(0);
  });

  test("the sign-out message covers no control at 390, 767, 768 and 1280 px", async ({ page }) => {
    await enterShell(page);
    const device = new OtherDevice(page);
    const alert = page.getByRole("alert");
    const heading = page.getByRole("heading", { level: 1, name: "Your trips" });
    const listNewTrip = page.getByRole("main").getByRole("link", { name: "New trip", exact: true });
    try {
      for (const list of ["empty", "one trip"] as const) {
        if (list === "one trip") await device.create(exampleTrip({ title: "Message trip" }));
        await page.goto("/");
        await settled(page, heading);
        if (list === "empty") await expect(page.getByText("No trips yet")).toBeVisible();
        else await expect(page.getByText("Message trip")).toBeVisible();

        // Each width as it is with no message
        const before = new Map<number, Awaited<ReturnType<typeof frameAt>>>();
        for (const width of WIDTHS) before.set(width, await frameAt(page, width));

        // The answer is lost: the page cannot tell whether the session ended
        await page.route("**/v1/auth/sign-out", (route) => route.abort("connectionreset"));
        await signOutFromMenu(page);
        await expect(alert).toHaveText("Sign-out couldn't be confirmed. Try again.");
        await page.unrouteAll();

        for (const width of WIDTHS) {
          const label = `${list}, ${width}`;
          const was = before.get(width);
          const now = await frameAt(page, width);
          expect(now.covered, `${label}: the message covers nothing`).toEqual([]);
          expect(now.overflow, `${label}: no sideways scroll`).toBe(false);
          if (width < 768) {
            expect(now.row, `${label}: the account row keeps its height`).toBe(was?.row);
            expect(now.newTrip, `${label}: the list's New trip stays put`).toEqual(was?.newTrip);
          } else {
            expect(now.topBar, `${label}: the top bar keeps 64 px`).toBe(64);
            expect(now.row, `${label}: the row shows`).toBeGreaterThan(0);
            expect(now.heading - (was?.heading ?? 0), `${label}: the page moves by the row`).toBe(
              now.rowBlock,
            );
          }
          // Tab reaches the account button, and Enter opens the menu with Sign out enabled
          await toTop(page);
          let reached = false;
          for (let presses = 0; presses < 12 && !reached; presses++) {
            await page.keyboard.press("Tab");
            reached = await accountButton(page).evaluate(
              (button) => button === document.activeElement,
            );
          }
          expect(reached, `${label}: Tab reaches the account button`).toBe(true);
          await page.keyboard.press("Enter");
          await expect(page.getByRole("menu")).toBeVisible();
          await expectSignOutEnabled(page, label);
          await page.keyboard.press("Escape");
          await expect(page.getByRole("menu")).toHaveCount(0);
          await expect(alert).toBeVisible();
        }
      }
    } finally {
      await deleteAllTrips(device);
    }
    // Control: the list's New trip is the one the phone checks measured
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(listNewTrip).toBeVisible();
  });
});

/**
 * The page at one width: the heading's top, the account row's height and the room it takes (its
 * height and bottom margin), the top bar's height, the list's New trip box, any sideways scroll,
 * and every visible control the message's box meets.
 */
async function frameAt(page: Page, width: number) {
  await page.setViewportSize({ width, height: 800 });
  await frames(page);
  return await page.evaluate(() => {
    const box = (element: Element | null | undefined) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return rect.width === 0 && rect.height === 0
        ? null
        : { x: rect.x, y: rect.y + window.scrollY, width: rect.width, height: rect.height };
    };
    const row = document.querySelector('[data-shell="account-row"]');
    const rowBox = row?.getBoundingClientRect();
    const rowShown = rowBox && rowBox.height > 0 ? rowBox.height : 0;
    const margin = row ? Number.parseFloat(getComputedStyle(row).marginBottom) : 0;
    const heading = document.querySelector("main h1")?.getBoundingClientRect().top ?? 0;
    const alert = document.querySelector('[role="alert"]')?.getBoundingClientRect();
    const covered: string[] = [];
    if (alert && alert.width > 0) {
      for (const control of document.querySelectorAll("a, button, input, select, textarea")) {
        const rect = control.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const meets =
          rect.left < alert.right &&
          rect.right > alert.left &&
          rect.top < alert.bottom &&
          rect.bottom > alert.top;
        if (meets) covered.push(control.outerHTML.slice(0, 120));
      }
    }
    const newTrip = [...document.querySelectorAll("main a")].find(
      (link) => link.textContent?.trim() === "New trip",
    );
    return {
      heading: heading + window.scrollY,
      row: rowShown,
      rowBlock: rowShown > 0 ? rowShown + margin : 0,
      topBar: document.querySelector('[data-shell="top-bar"]')?.getBoundingClientRect().height ?? 0,
      newTrip: box(newTrip),
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      covered,
    };
  });
}

/** A computed style property of one element. */
const styleOf = (target: Locator, property: string) =>
  target.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

/** A new load of the trips list, with no click or key on the page since it loaded. */
async function freshPage(page: Page, first: boolean): Promise<void> {
  if (first) await enterShell(page);
  await page.reload();
  await afterReload(page);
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
