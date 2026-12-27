import { test as base, expect, type Locator, type Page, type Request } from "@playwright/test";
import type { BookingList, Itinerary, NewTrip, TripChange, TripList } from "../../src/api/trips.ts";
import { uuidv7 } from "../../src/routes/trips/ids.ts";
import { accountButton, cloud, startSignIn, type Traveler } from "../helpers.ts";
import { tripTravelers } from "../trip-travelers.ts";

export { tripTravelers };

/*
 * Shared setup for the trip scenarios: a phone with touch, held far from the trips' own zones, and a
 * signed-in traveler. Writes and the reads that check them use the real API and Postgres. Only
 * faults, delays and values the API can't produce yet are stubbed.
 */

/** Signs in from the app's sign-in screen. Waits for the account button, which every signed-in screen has. */
export async function signIn(page: Page, traveler: Traveler): Promise<void> {
  await page.goto("/");
  await startSignIn(page);
  await page.getByRole("button", { name: `Sign in as ${traveler.name}` }).click();
  await expect(accountButton(page)).toBeVisible();
  const device = await page.evaluate(() => ({
    width: window.innerWidth,
    touch: navigator.maxTouchPoints > 0,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }));
  expect(device, "test.use(PHONE)").toEqual({
    width: PHONE.viewport.width,
    touch: true,
    zone: PHONE.timezoneId,
  });
}

/** A file as the phone's picker hands it over. Its type can be wrong. */
export interface SentFile {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

/**
 * The same traveler on another device: direct API calls, which no `page.route` sees. They share the
 * page's session cookie, and a write carries the `Origin` a browser would add.
 */
export class OtherDevice {
  readonly #page: Page;

  constructor(page: Page) {
    this.#page = page;
  }

  async #send(method: "GET" | "POST", path: string, body?: unknown) {
    return await this.#page.request.fetch(`${cloud.appUrl()}${path}`, {
      method,
      headers: method === "POST" ? { Origin: cloud.appUrl(), "Idempotency-Key": uuidv7() } : {},
      ...(body === undefined ? {} : { data: body }),
    });
  }

  async trips(): Promise<TripList["trips"]> {
    const res = await this.#send("GET", "/v1/trips?limit=100");
    expect(res.status()).toBe(200);
    return ((await res.json()) as TripList).trips;
  }

  async read(tripId: string): Promise<Itinerary> {
    const res = await this.#send("GET", `/v1/trips/${tripId}`);
    expect(res.status()).toBe(200);
    return (await res.json()) as Itinerary;
  }

  async bookings(tripId: string): Promise<BookingList["bookings"]> {
    const res = await this.#send("GET", `/v1/trips/${tripId}/bookings`);
    expect(res.status()).toBe(200);
    return ((await res.json()) as BookingList).bookings;
  }

  /** The budget's projected total, in the trip's home currency. */
  async projected(tripId: string): Promise<number> {
    const res = await this.#send("GET", `/v1/trips/${tripId}/budget`);
    expect(res.status()).toBe(200);
    const { projected } = (await res.json()) as { projected: { amountMinor: number } };
    return projected.amountMinor;
  }

  /** Adds a file to a booking, and answers with its id. */
  async addFile(tripId: string, bookingId: string, file: SentFile): Promise<string> {
    const id = uuidv7();
    const res = await this.#page.request.post(
      `${cloud.appUrl()}/v1/trips/${tripId}/bookings/${bookingId}/files`,
      {
        headers: { Origin: cloud.appUrl(), "Idempotency-Key": uuidv7() },
        multipart: { id, file },
      },
    );
    expect(res.status(), await res.text()).toBe(201);
    return id;
  }

  /** The API's answer to a download. */
  async file(tripId: string, fileId: string): Promise<{ status: number; bytes: Buffer }> {
    const res = await this.#send("GET", `/v1/trips/${tripId}/files/${fileId}`);
    return { status: res.status(), bytes: await res.body() };
  }

  async create(trip: NewTrip): Promise<string> {
    const res = await this.#send("POST", "/v1/trips", trip);
    expect(res.status(), await res.text()).toBe(201);
    return trip.id;
  }

  async change(tripId: string, ...changes: TripChange[]): Promise<void> {
    const res = await this.#send("POST", `/v1/trips/${tripId}/changes`, { changes });
    expect(res.status(), await res.text()).toBe(200);
  }
}

/** The example trip: Tokyo Oct 4 to 8 2027, then Bangkok, two hours behind, Oct 8 to 12. */
export function exampleTrip(over: Partial<NewTrip> = {}): NewTrip {
  return {
    id: uuidv7(),
    title: "Autumn test trip",
    startDate: "2027-10-04",
    endDate: "2027-10-12",
    cities: [
      {
        id: uuidv7(),
        name: "Tokyo",
        tz: "Asia/Tokyo",
        startDate: "2027-10-04",
        endDate: "2027-10-08",
      },
      {
        id: uuidv7(),
        name: "Bangkok",
        tz: "Asia/Bangkok",
        startDate: "2027-10-08",
        endDate: "2027-10-12",
      },
    ],
    ...over,
  };
}

type StopAdd = Extract<TripChange, { type: "stop.add" }>;

/** A stop on Oct 5, first on its day unless told otherwise. */
export function newStop(title: string, over: Partial<StopAdd> = {}): StopAdd {
  return {
    type: "stop.add",
    id: uuidv7(),
    date: "2027-10-05",
    afterStopId: null,
    title,
    kind: "food",
    ...over,
  };
}

type BookingAdd = Extract<TripChange, { type: "booking.add" }>;
type PartInput = BookingAdd["parts"][number];

/** Manila Oct 4 23:50 to Tokyo Oct 5 05:10, as printed on the ticket. */
export const NIGHT_FLIGHT: PartInput = {
  number: "ZZ 428",
  start: {
    date: "2027-10-04",
    time: "23:50",
    tz: "Asia/Manila",
    name: "Example Manila Airport",
    airport: "MNL",
    terminal: "3",
    address: "1 Example Road, Manila",
  },
  end: {
    date: "2027-10-05",
    time: "05:10",
    tz: "Asia/Tokyo",
    name: "Example Tokyo Airport",
    airport: "HND",
    terminal: "2",
    address: "2 Example Road, Tokyo",
  },
};

/** The button that shows a flight's terminal, airport name and address. */
export function addPlace(end: Locator): Locator {
  return end.getByRole("button", { name: "More details", exact: true });
}

/** A flight end's airport field: a code, or a search by code, name or city. */
export function airportField(end: Locator): Locator {
  return end.getByRole("combobox", { name: "Airport", exact: true });
}

/** The airport table's file, which a flight form fetches when it opens. */
export const isAirportTable = (url: URL) => /\/assets\/airport-table-[^/]+\.js$/.test(url.pathname);

/** Waits until the flight form has the airport table. */
export async function airportsArrived(page: Page): Promise<void> {
  const parts = page.locator("[data-airports]");
  await expect(parts.first()).toBeVisible();
  for (const part of await parts.all())
    await expect(part).toHaveAttribute("data-airports", "ready");
}

/** A flight part's "Look up flight" button: the nth on the form. */
export function lookupButton(page: Page, nth = 0): Locator {
  return page.getByRole("button", { name: "Look up flight", exact: true }).nth(nth);
}

export const isLookupPost = (url: URL) => url.pathname === "/v1/flight-lookups";
export const isLookupGet = (url: URL) => url.pathname.startsWith("/v1/flight-lookups/");

/** One flight lookup request the page sent. */
export interface LookupSent {
  method: string;
  path: string;
  key: string | undefined;
  json: Record<string, unknown> | null;
}

/** Every flight lookup request the page sends, as it happens, whatever is stubbed. */
export function trackLookups(page: Page): LookupSent[] {
  const sent: LookupSent[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!isLookupPost(url) && !isLookupGet(url)) return;
    sent.push({
      method: request.method(),
      path: url.pathname,
      key: request.headers()["idempotency-key"],
      json:
        request.method() === "POST" ? (request.postDataJSON() as Record<string, unknown>) : null,
    });
  });
  return sent;
}

/** A poll's answer written in a scenario; `id` is filled in from the path. */
export type LookupAnswer = Record<string, unknown> & { status: string };

/**
 * Answers every lookup the page sends with written answers: the `POST` with 202 and each `GET`, in
 * turn, with the next of `answers` (the last one again once they run out). Nothing reaches the API.
 */
export async function answerLookups(
  page: Page,
  ...answers: { body: LookupAnswer; retryAfter?: string }[]
): Promise<void> {
  let next = 0;
  await page.route(isLookupPost, (route) => {
    const { id } = route.request().postDataJSON() as { id: string };
    return route.fulfill({ status: 202, json: { id, status: "queued" } });
  });
  await page.route(isLookupGet, (route) => {
    const answer = answers[Math.min(next, answers.length - 1)];
    next += 1;
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    return route.fulfill({
      status: 200,
      json: { id, ...answer?.body },
      headers: answer?.retryAfter === undefined ? {} : { "Retry-After": answer.retryAfter },
    });
  });
}

/**
 * Holds each lookup `GET` until `release`; then it goes on to the API, or, given `answer`, gets that
 * written answer (and the `POST` is then answered here too). Either way not when the page dropped it:
 * `cancelled` counts the lookup `GET`s the page cancelled.
 */
export async function holdLookupGets(page: Page, answer?: LookupAnswer) {
  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  let cancelled = 0;
  page.on("requestfailed", (request) => {
    if (isLookupGet(new URL(request.url()))) cancelled += 1;
  });
  if (answer !== undefined) {
    await page.route(isLookupPost, (route) => {
      const { id } = route.request().postDataJSON() as { id: string };
      return route.fulfill({ status: 202, json: { id, status: "queued" } });
    });
  }
  await page.route(isLookupGet, async (route) => {
    reached.resolve();
    await held.promise;
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    await (answer === undefined
      ? route.continue()
      : route.fulfill({ status: 200, json: { id, ...answer } })
    ).catch(() => undefined);
  });
  return { reached: reached.promise, release: () => held.resolve(), cancelled: () => cancelled };
}

/** A booking made on another device: the night flight, unless told otherwise. */
export function newBooking(title: string, over: Partial<BookingAdd> = {}): BookingAdd {
  return {
    type: "booking.add",
    id: uuidv7(),
    bookingType: "flight",
    title,
    parts: [NIGHT_FLIGHT],
    ...over,
  };
}

/** One trip write the page sent. */
export interface Write {
  key: string | undefined;
  path: string;
  body: string | null;
  json: Record<string, unknown>;
}

export function isTripWrite(request: Request): boolean {
  return request.method() === "POST" && new URL(request.url()).pathname.startsWith("/v1/trips");
}

/** Every trip write the page sends, as it happens, whatever is stubbed. */
export function trackWrites(page: Page): Write[] {
  const writes: Write[] = [];
  page.on("request", (request) => {
    if (!isTripWrite(request)) return;
    writes.push({
      key: request.headers()["idempotency-key"],
      path: new URL(request.url()).pathname,
      body: request.postData(),
      json: request.postDataJSON() as Record<string, unknown>,
    });
  });
  return writes;
}

/** The single change in a write. */
export function changeIn(write: Write | undefined): Record<string, unknown> {
  const changes = write?.json.changes as Record<string, unknown>[] | undefined;
  expect(changes).toHaveLength(1);
  return changes?.[0] ?? {};
}

/** A trip read's path, and nothing else under it. */
export function tripPath(tripId: string): (url: URL) => boolean {
  return (url) => url.pathname === `/v1/trips/${tripId}`;
}
export function changesPath(tripId: string): (url: URL) => boolean {
  return (url) => url.pathname === `/v1/trips/${tripId}/changes`;
}

/** Does something that makes the page read the trip again, and waits for that read's answer. */
export async function whileItRereads(
  page: Page,
  tripId: string,
  act: () => Promise<void>,
): Promise<void> {
  const path = tripPath(tripId);
  const read = page.waitForResponse(
    (res) => res.request().method() === "GET" && path(new URL(res.url())),
  );
  await act();
  await (await read).finished();
}

export function bookingsPath(tripId: string): (url: URL) => boolean {
  return (url) => url.pathname === `/v1/trips/${tripId}/bookings`;
}

/** Changes the trip reads the page gets. The rest of the answer stays the API's own. */
export async function rewriteTrip(
  page: Page,
  tripId: string,
  rewrite: (plan: Itinerary) => void,
): Promise<void> {
  await page.route(tripPath(tripId), async (route) => {
    const response = await route.fetch();
    const plan = (await response.json()) as Itinerary;
    rewrite(plan);
    await route.fulfill({ response, json: plan });
  });
}

/** Changes the bookings the page reads. The rest of the answer stays the API's own. */
export async function rewriteBookings(
  page: Page,
  tripId: string,
  rewrite: (bookings: BookingList["bookings"]) => void,
): Promise<void> {
  await page.route(bookingsPath(tripId), async (route) => {
    const response = await route.fetch();
    const list = (await response.json()) as BookingList;
    rewrite(list.bookings);
    await route.fulfill({ response, json: list });
  });
}

export const day = (page: Page) => page.getByTestId("day-view");
export const stopCards = (page: Page) => page.getByTestId("stop");
export const stopCard = (page: Page, title: string) =>
  stopCards(page).filter({ has: page.getByRole("heading", { name: title, exact: true }) });
export const stopTitles = (page: Page) => stopCards(page).getByRole("heading").allTextContents();
export const bookingCards = (page: Page) => page.getByTestId("booking");
export const bookingCard = (page: Page, title: string) =>
  bookingCards(page).filter({ has: page.getByRole("heading", { name: title, exact: true }) });
/** One end of the form's nth flight, train or stay: `Departure`, `Check-in`, `Start`. */
export const endFields = (page: Page, words: string, nth = 0) =>
  page.getByRole("group", { name: words, exact: true }).nth(nth);

/** Chooses a zone in a booking form's zone field, the way a traveler does. */
export async function chooseZone(page: Page, label: string, zone: string): Promise<void> {
  const field = page.getByRole("combobox", { name: label, exact: true });
  await field.fill("");
  // Its last part finds it. The whole name would pick it without the list.
  await field.pressSequentially(zone.split("/").at(-1) ?? "");
  const option = page.getByRole("option", { name: zone.replaceAll("_", " "), exact: true });
  await revealed(option);
  await option.click();
  await expect(field).toHaveValue(zone);
}

export const saveButton = (page: Page) =>
  page.getByRole("dialog").getByRole("button", { name: "Save", exact: true });

/**
 * Waits until a dialog or list can be seen. On a touch screen React Aria keeps it hidden until the
 * phone's keyboard has opened, or for 600 ms when none does, as here.
 */
export async function revealed(overlay: Locator): Promise<void> {
  await expect
    .poll(() => overlay.evaluate((element) => element.checkVisibility({ opacityProperty: true })))
    .toBe(true);
}

/**
 * Lets the next trip write reach the API, then drops the answer. `applied` is what the API said,
 * which is the proof that the fault was "applied, but the answer was lost". Later writes pass.
 */
export async function loseNextAnswer(page: Page) {
  const answered = Promise.withResolvers<{ status: number; replayed: boolean }>();
  let lost = false;
  await page.route(
    (url) => url.pathname.startsWith("/v1/trips"),
    async (route) => {
      if (lost || !isTripWrite(route.request())) return route.fallback();
      lost = true;
      const response = await route.fetch();
      answered.resolve({
        status: response.status(),
        replayed: response.headers()["idempotent-replayed"] === "true",
      });
      await route.abort("connectionreset");
    },
  );
  return { applied: answered.promise };
}

/** Taps Try again and returns the answer to that one request. */
export async function tryAgain(page: Page) {
  const answer = page.waitForResponse((res) => isTripWrite(res.request()));
  await page.getByRole("button", { name: "Try again" }).click();
  const response = await answer;
  return { status: response.status(), replayed: await response.headerValue("idempotent-replayed") };
}

/** Opens the add dialog and fills it in, without saving. */
export async function fillNewStop(
  page: Page,
  values: { title: string; kind?: string; time?: string; minutes?: string; note?: string },
): Promise<void> {
  await page.getByRole("button", { name: "Add stop" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Title").fill(values.title);
  if (values.kind !== undefined) await dialog.getByLabel("Kind").selectOption(values.kind);
  if (values.time !== undefined) await dialog.getByLabel("Time (optional)").fill(values.time);
  if (values.minutes !== undefined) await dialog.getByLabel("Minutes").fill(values.minutes);
  if (values.note !== undefined) await dialog.getByLabel("Note (optional)").fill(values.note);
}

export async function addStop(
  page: Page,
  values: Parameters<typeof fillNewStop>[1],
): Promise<void> {
  await fillNewStop(page, values);
  await saveButton(page).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

/** Names, sizes, input text size and sideways scrolling, for what is on screen now. */
export async function expectTouchable(page: Page, screen: string, part?: Locator): Promise<void> {
  const dialog = page.getByRole("dialog");
  const scope = part ?? ((await dialog.count()) > 0 ? dialog : page.getByRole("main"));
  const all = await scope
    .locator("a[href], button, input, select, textarea, [role=option]")
    .filter({ visible: true })
    .all();
  expect(all.length, screen).toBeGreaterThan(0);
  for (const control of all) {
    await expect(control, screen).toHaveAccessibleName(/\S/);
    const { html, width, height, fontSize, typed } = await control.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return {
        html: element.outerHTML.slice(0, 120),
        width: box.width,
        height: box.height,
        fontSize: Number.parseFloat(getComputedStyle(element).fontSize),
        typed: element.matches("input, select, textarea"),
      };
    });
    expect(width, `${screen}: width of ${html}`).toBeGreaterThanOrEqual(44);
    expect(height, `${screen}: height of ${html}`).toBeGreaterThanOrEqual(44);
    if (typed) expect(fontSize, `${screen}: text of ${html}`).toBeGreaterThanOrEqual(16);
  }
  const { scroll, width } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    width: window.innerWidth,
  }));
  expect(width, screen).toBe(390);
  expect(scroll, `${screen}: sideways scroll`).toBeLessThanOrEqual(390);
}

/**
 * The contrast of every piece of text, and of the focus ring of every control, from computed
 * colours. Text in a disabled control is left out, as WCAG does.
 */
export async function measureContrast(page: Page, part: string) {
  return page.evaluate((selector) => {
    type Rgba = [number, number, number, number];
    const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("no canvas");
    const parse = (colour: string): Rgba => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const over = (top: Rgba, below: Rgba): Rgba => {
      const mix = (i: 0 | 1 | 2) => top[i] * top[3] + below[i] * (1 - top[3]);
      return [mix(0), mix(1), mix(2), 1];
    };
    const background = (element: Element | null): Rgba => {
      if (element === null) return [255, 255, 255, 1];
      const own = parse(getComputedStyle(element).backgroundColor);
      return own[3] === 1 ? own : over(own, background(element.parentElement));
    };
    const luminance = ([r, g, b]: Rgba) => {
      const linear = (value: number) => {
        const part = value / 255;
        return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    };
    const contrast = (one: Rgba, two: Rgba) => {
      const [light, dark] = [luminance(one), luminance(two)].sort((a, b) => b - a) as [
        number,
        number,
      ];
      return (light + 0.05) / (dark + 0.05);
    };
    const shown = (element: Element) =>
      element.checkVisibility({ opacityProperty: true, visibilityProperty: true });

    const scope = document.querySelector(selector) ?? document.querySelector("main");
    if (!scope) throw new Error("no screen");
    const text: { what: string; ratio: number }[] = [];
    const measure = (element: Element, colour: string, what: string) => {
      const below = background(element);
      text.push({ what, ratio: contrast(over(parse(colour), below), below) });
    };
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const element = walker.currentNode.parentElement;
      const words = walker.currentNode.textContent?.trim();
      if (!element || !words || !shown(element) || element.closest(":disabled, option")) continue;
      measure(element, getComputedStyle(element).color, words);
    }
    for (const field of scope.querySelectorAll("input, select, textarea")) {
      if (!shown(field) || field.matches(":disabled")) continue;
      measure(field, getComputedStyle(field).color, `value of ${field.id}`);
      if (field.hasAttribute("placeholder")) {
        measure(
          field,
          getComputedStyle(field, "::placeholder").color,
          `placeholder of ${field.id}`,
        );
      }
    }

    const rings: { what: string; ratio: number; width: number; visible: boolean }[] = [];
    const back = document.activeElement;
    for (const control of scope.querySelectorAll<HTMLElement>(
      "a[href], button, input, select, textarea, li[tabindex]",
    )) {
      if (!shown(control) || control.matches(":disabled, [tabindex='-1']:not(li)")) continue;
      control.focus({ preventScroll: true });
      const style = getComputedStyle(control);
      const below = background(control.parentElement);
      rings.push({
        what: control.outerHTML.slice(0, 100),
        ratio: contrast(over(parse(style.outlineColor), below), below),
        width: Number.parseFloat(style.outlineWidth),
        visible: control.matches(":focus-visible") && style.outlineStyle !== "none",
      });
    }
    if (back instanceof HTMLElement) back.focus({ preventScroll: true });
    // A list's active option is only marked as such: real focus stays in the field. Its outline is
    // drawn inside it.
    for (const option of scope.querySelectorAll("[role=option][data-focused]")) {
      const style = getComputedStyle(option);
      const below = background(option);
      rings.push({
        what: option.outerHTML.slice(0, 100),
        ratio: contrast(over(parse(style.outlineColor), below), below),
        width: Number.parseFloat(style.outlineWidth),
        visible: style.outlineStyle !== "none",
      });
    }
    return { text, rings };
  }, part);
}

export async function expectContrast(
  page: Page,
  screen: string,
  part = "[role=dialog]",
): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    // The ring shows for the keyboard, not for a tap.
    await page.keyboard.press("Shift");
    const { text, rings } = await measureContrast(page, part);
    expect(text.length, screen).toBeGreaterThan(2);
    expect(rings.length, screen).toBeGreaterThan(0);
    for (const { what, ratio } of text) {
      expect(ratio, `${screen}, ${colorScheme}: ${what}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const { what, ratio, width, visible } of rings) {
      expect(visible, `${screen}, ${colorScheme}: ring on ${what}`).toBe(true);
      expect(width, `${screen}, ${colorScheme}: ring on ${what}`).toBeGreaterThanOrEqual(2);
      expect(ratio, `${screen}, ${colorScheme}: ring on ${what}`).toBeGreaterThanOrEqual(3);
    }
  }
}

export async function tabTo(page: Page, control: Locator, most = 30): Promise<void> {
  for (let presses = 0; presses < most; presses++) {
    if (await control.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(control).toBeFocused();
}

/**
 * An iPhone's screen, with touch, in a zone far from the example trip's. Every spec file starts with
 * `test.use(PHONE)`: set here instead, it would reach only the first file that loads this one.
 */
export const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  timezoneId: "America/Los_Angeles",
};

interface Fixtures {
  traveler: Traveler;
  /** The signed-in page's other device. Every trip the traveler has is deleted after the test. */
  device: OtherDevice;
}

export const test = base.extend<Fixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the pattern for dependencies
  traveler: async ({}, use) => use(tripTravelers().everyday),
  device: async ({ page, traveler }, use) => {
    await signIn(page, traveler);
    const device = new OtherDevice(page);
    await use(device);
    for (const { id } of await device.trips()) await device.change(id, { type: "trip.delete" });
  },
});

export { expect };
