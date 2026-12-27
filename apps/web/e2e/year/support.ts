import { expect, type Page, type Route, type TestInfo } from "@playwright/test";
import { tokens } from "@whenture/tokens";

/** Every year scenario runs once per scheme, so every screenshot exists light and dark. */
export const SCHEMES = ["light", "dark"] as const;
export type Scheme = (typeof SCHEMES)[number];

/** `#RRGGBB` as the browser reports a computed colour. */
export function rgb(hex: string): string {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255})`;
}

/** A token's computed colour in the running scheme. */
export function tokenColour(name: keyof typeof tokens, scheme: Scheme): string {
  return rgb(tokens[name][scheme]);
}

/** A full-page screenshot of one state, attached as `<state>-<scheme>.png`. */
export async function snap(
  page: Page,
  testInfo: TestInfo,
  state: string,
  scheme: Scheme,
): Promise<void> {
  const name = `${state}-${scheme}.png`;
  const path = testInfo.outputPath(name);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

export function json(body: unknown) {
  return {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(body),
  } satisfies Parameters<Route["fulfill"]>[0];
}

/** A promise the test resolves to let a held response go. */
export function gate(): { wait: Promise<void>; release: () => void } {
  let release = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

export interface ApiCall {
  method: string;
  url: URL;
  /** Set when the browser gave the request up (aborted or failed). */
  failed: boolean;
}

/** Every request the page makes to the API, with its method, as it happens. */
export function trackApiCalls(page: Page): ApiCall[] {
  const calls: ApiCall[] = [];
  const byRequest = new Map<unknown, ApiCall>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/v1/")) return;
    const call = { method: request.method(), url, failed: false };
    byRequest.set(request, call);
    calls.push(call);
  });
  page.on("requestfailed", (request) => {
    const call = byRequest.get(request);
    if (call) call.failed = true;
  });
  return calls;
}

/** Year requests only, from a list of tracked API requests. */
export function yearRequests(urls: URL[]): URL[] {
  return urls.filter((url) => url.pathname === "/v1/year");
}

/** The grid's row names, in order. */
export async function rowNames(page: Page): Promise<string[]> {
  return page.getByTestId("year-row").getByRole("rowheader").allTextContents();
}

/** Waits until the API request count settles at `count` and stays there. */
export async function expectSettled(
  requests: readonly unknown[],
  count: number,
  page: Page,
): Promise<void> {
  await expect.poll(() => requests.length).toBe(count);
  await page.waitForTimeout(500);
  expect(requests).toHaveLength(count);
}
