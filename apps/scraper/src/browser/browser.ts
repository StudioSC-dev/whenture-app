import { type Browser, type BrowserContext, chromium, type Page } from "playwright";

export const VIEWPORT = { width: 1280, height: 800 } as const;
export const LOCALE = "en-PH";
export const TIMEZONE = "Asia/Manila";

/** Chromium flags that keep the browser lean: no extensions, GPU, background tasks or sync. */
export const LAUNCH_ARGS = [
  "--disable-extensions",
  "--disable-gpu",
  "--disable-background-networking",
  "--disable-sync",
  "--disable-component-update",
  "--disable-default-apps",
  "--mute-audio",
  "--no-first-run",
  `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
] as const;

export type LaunchOptions = {
  /** A visible full Chromium (for exploring on a laptop). Default: the headless shell. */
  headed?: boolean;
};

/**
 * Headless uses Playwright's Chromium headless shell, which needs less memory than full
 * Chromium; headed uses the full browser (`playwright install chromium`).
 */
export function launchBrowser(opts: LaunchOptions = {}): Promise<Browser> {
  return chromium.launch({ headless: !opts.headed, args: [...LAUNCH_ARGS] });
}

/** Hosts whose requests are always blocked (ads and analytics), matched with their subdomains. */
export const BLOCKED_HOSTS = [
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "google-analytics.com",
  "googletagmanager.com",
  "googletagservices.com",
  "adservice.google.com",
  "facebook.net",
  "hotjar.com",
  "scorecardresearch.com",
  "criteo.com",
  "criteo.net",
  "taboola.com",
  "outbrain.com",
  "amazon-adsystem.com",
  "adnxs.com",
  "clarity.ms",
] as const;

const BLOCKED_RESOURCE_TYPES: ReadonlySet<string> = new Set(["image", "font", "media"]);

/** Pure: whether a request is dropped before it leaves the browser. */
export function shouldBlockRequest(req: { resourceType: string; url: string }): boolean {
  if (BLOCKED_RESOURCE_TYPES.has(req.resourceType)) return true;
  let host: string;
  try {
    host = new URL(req.url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return BLOCKED_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
}

/** A fresh context for one job: Philippine locale and time zone, small window, request blocking. */
export async function newJobContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({
    locale: LOCALE,
    timezoneId: TIMEZONE,
    viewport: { ...VIEWPORT },
  });
  await context.route("**/*", (route) => {
    const request = route.request();
    if (shouldBlockRequest({ resourceType: request.resourceType(), url: request.url() })) {
      return route.abort("blockedbyclient");
    }
    return route.continue();
  });
  return context;
}

/** One context and one page for the length of `fn`; the context is always closed after. */
export async function withJobPage<T>(browser: Browser, fn: (page: Page) => Promise<T>): Promise<T> {
  const context = await newJobContext(browser);
  try {
    return await fn(await context.newPage());
  } finally {
    await context.close().catch(() => undefined);
  }
}

export type RestartLimits = { maxJobsPerBrowser: number; browserLimitMb: number };

/**
 * Pure: restart the browser every `maxJobsPerBrowser` jobs, or when its memory passes
 * `browserLimitMb`, to clear Chromium's slow leaks. Memory is null when it can't be read.
 */
export function shouldRestartBrowser(
  state: { jobsSinceLaunch: number; memoryMb: number | null },
  limits: RestartLimits,
): boolean {
  if (state.jobsSinceLaunch >= limits.maxJobsPerBrowser) return true;
  return state.memoryMb !== null && state.memoryMb > limits.browserLimitMb;
}

/** Hands a runner a page for one job and owns the browser's lifetime. */
export interface PageProvider {
  withPage<T>(fn: (page: Page) => Promise<T>): Promise<T>;
  /** After a page job: restart per `shouldRestartBrowser`. Memory is the container's, or null. */
  afterJob(memoryMb: number | null): Promise<void>;
  close(): Promise<void>;
}

/**
 * One browser, launched lazily on the first job that needs a page (a stub-only run never starts
 * one), closed and relaunched every `maxJobsPerBrowser` jobs or past `browserLimitMb`.
 */
export class BrowserSession implements PageProvider {
  readonly #limits: RestartLimits;
  readonly #launch: () => Promise<Browser>;
  #browser: Browser | null = null;
  #jobsSinceLaunch = 0;

  constructor(limits: RestartLimits, launch: () => Promise<Browser> = () => launchBrowser()) {
    this.#limits = limits;
    this.#launch = launch;
  }

  get launched(): boolean {
    return this.#browser !== null;
  }

  async withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    if (this.#browser === null || !this.#browser.isConnected()) {
      this.#browser = await this.#launch();
      this.#jobsSinceLaunch = 0;
    }
    this.#jobsSinceLaunch++;
    return withJobPage(this.#browser, fn);
  }

  async afterJob(memoryMb: number | null): Promise<void> {
    if (this.#browser === null) return;
    if (shouldRestartBrowser({ jobsSinceLaunch: this.#jobsSinceLaunch, memoryMb }, this.#limits)) {
      await this.close();
    }
  }

  async close(): Promise<void> {
    const browser = this.#browser;
    this.#browser = null;
    this.#jobsSinceLaunch = 0;
    await browser?.close().catch(() => undefined);
  }
}
