import { expect, type Page, test } from "@playwright/test";
import { fontName } from "../test/helpers/first-paint.ts";
import { cloud, signInAs, trackApiRequests } from "./helpers.ts";

const MONTH_PATH =
  "/destinations/0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e3f/month?month=2027-02&origin=MNL&cabin=economy";

test.describe("signed-in empty trip screen", () => {
  test("signing in through the test issuer lands on No trips yet", async ({ page }) => {
    const [traveler] = cloud.travelers();
    if (!traveler) throw new Error("no traveler");
    await page.goto("/");
    await signInAs(page, traveler);
    await expect(page.getByRole("heading", { name: "Trips" })).toBeVisible();
    await expect(page.getByTestId("trips-empty")).toHaveAttribute("data-user-id", traveler.userId);
  });
});

test.describe("cloud price screens are unavailable", () => {
  test("a direct visit to / shows the trip screen and a month path shows not found", async ({
    page,
  }) => {
    const [traveler] = cloud.travelers();
    if (!traveler) throw new Error("no traveler");
    const api = trackApiRequests(page);
    await page.goto("/");
    await signInAs(page, traveler);

    await page.goto("/");
    await expect(page.getByText("No trips yet")).toBeVisible();
    await expect(page.getByTestId("not-found")).toHaveCount(0);

    await page.goto(MONTH_PATH);
    await expect(page.getByTestId("not-found")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    await expect(page.getByText("No trips yet")).toHaveCount(0);

    // Only the session check and the trip list reached the API: never the year or month endpoints.
    const paths = api.map((request) => new URL(request.url()).pathname);
    expect(paths.length).toBeGreaterThan(0);
    expect(new Set(paths)).toEqual(new Set(["/v1/me", "/v1/trips"]));
  });
});

test.describe("development sign-in", () => {
  test("the bearer paste control is absent without WHENTURE_ENV=dev and present with it", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByRole("button", { name: "Continue to sign-in" })).toBeVisible();
    await expect(page.getByLabel("Bearer token")).toHaveCount(0);

    await page.goto(cloud.devAppUrl());
    await expect(page.getByRole("button", { name: "Continue to sign-in" })).toBeVisible();
    await expect(page.getByLabel("Bearer token")).toBeVisible();
  });
});

test.describe("the service worker leaves the API's paths to the API", () => {
  test.use({ serviceWorkers: "allow" });

  test("with the worker in control, /v1 and /openapi.json navigations get the API's responses, not the app shell", async ({
    page,
  }) => {
    await page.goto("/");
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);

    // The worker is answering navigations: a client route is the app shell, from the worker.
    const shell = await page.goto("/some/client/route");
    expect(shell?.fromServiceWorker()).toBe(true);
    await expect(page.getByRole("button", { name: "Continue to sign-in" })).toBeVisible();

    for (const path of ["/v1", "/v1?x=1", "/v%31"]) {
      const res = await page.goto(path);
      if (!res) throw new Error(`no response for ${path}`);
      expect(res.fromServiceWorker(), path).toBe(false);
      expect(res.status(), path).toBe(401);
      expect(res.headers()["content-type"], path).toBe("application/problem+json");
      expect(((await res.json()) as { status?: unknown }).status, path).toBe(401);
    }

    for (const path of ["/openapi.json", "/openapi%2Ejson"]) {
      const res = await page.goto(path);
      if (!res) throw new Error(`no response for ${path}`);
      expect(res.fromServiceWorker(), path).toBe(false);
      expect(res.status(), path).toBe(200);
      expect(res.headers()["content-type"], path).toMatch(/^application\/json/);
      expect(((await res.json()) as { openapi?: unknown }).openapi, path).toBe("3.1.0");
    }
    // Still under the worker's control throughout.
    await page.goto("/");
    expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  });
});

test.describe("the service worker holds the fonts and no API response", () => {
  test.use({ serviceWorkers: "allow" });

  /** Loads the page until its worker answers for it. */
  async function takeControl(page: Page): Promise<void> {
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  }

  test("with the worker in control, an offline reload paints IBM Plex Sans from the worker", async ({
    page,
    context,
  }) => {
    await page.goto("/");
    await takeControl(page);

    // Nothing left in the browser's own cache, and no network: only the worker can answer
    const session = await context.newCDPSession(page);
    await session.send("Network.clearBrowserCache");
    await context.setOffline(true);
    const answers = new Map<string, { fromWorker: boolean; ok: boolean }>();
    page.on("response", (response) => {
      if (response.request().resourceType() !== "font") return;
      const path = new URL(response.url()).pathname;
      answers.set(path, { fromWorker: response.fromServiceWorker(), ok: response.ok() });
    });
    let sessionChecks = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/v1/me") sessionChecks += 1;
    });
    await page.reload();
    // The session check needs the API, so this is as far as the app opens, after its three tries
    await expect(page.getByRole("heading", { name: "Whenture can't be reached" })).toBeVisible({
      timeout: 15_000,
    });
    expect(sessionChecks).toBe(3);

    const faces = [
      { weight: 400, name: "IBMPlexSans-Regular" },
      { weight: 500, name: "IBMPlexSans-Medium" },
      { weight: 600, name: "IBMPlexSans-SemiBold" },
    ];
    await page.evaluate(
      (weights) => {
        for (const weight of weights) {
          for (const [kind, text] of [
            ["text", "Tokyo 2027"],
            ["peso", "\u20b1"],
          ]) {
            const line = document.createElement("p");
            line.id = `${kind}-${weight}`;
            line.style.fontWeight = String(weight);
            line.textContent = text ?? "";
            document.body.append(line);
          }
        }
        const other = document.createElement("p");
        other.id = "undeclared";
        other.style.fontFamily = "'Never Declared'";
        other.textContent = "Tokyo 2027";
        document.body.append(other);
      },
      faces.map(({ weight }) => weight),
    );

    await session.send("DOM.enable");
    await session.send("CSS.enable");
    const paintedBy = async (selector: string): Promise<string[]> => {
      const { root } = await session.send("DOM.getDocument");
      const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector });
      const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
      return fonts.filter(({ glyphCount }) => glyphCount > 0).map((font) => font.postScriptName);
    };
    for (const { weight, name } of faces) {
      await expect.poll(() => paintedBy(`#text-${weight}`)).toEqual([name]);
      await expect.poll(() => paintedBy(`#peso-${weight}`)).toEqual([name]);
    }
    // The two controls: a family nobody declared, and the other weight's name
    expect((await paintedBy("#undeclared")).join()).not.toContain("IBMPlexSans");
    expect(await paintedBy("#text-400")).not.toEqual(["IBMPlexSans-SemiBold"]);

    // The built stylesheet's own addresses, each answered by the worker
    const declared = await page.evaluate(() =>
      [...document.styleSheets]
        .flatMap((sheet) => [...sheet.cssRules])
        .filter((rule) => rule instanceof CSSFontFaceRule)
        .map((rule) => /url\("([^"]+)"\)/.exec(rule.style.getPropertyValue("src"))?.[1] ?? "")
        .map((url) => new URL(url, document.baseURI).pathname),
    );
    expect(declared.map(fontName).sort()).toEqual([
      "ibm-plex-sans-latin-400-normal",
      "ibm-plex-sans-latin-500-normal",
      "ibm-plex-sans-latin-600-normal",
      "ibm-plex-sans-latin-ext-400-normal",
      "ibm-plex-sans-latin-ext-500-normal",
      "ibm-plex-sans-latin-ext-600-normal",
    ]);
    expect([...answers.keys()].sort()).toEqual([...declared].sort());
    for (const [path, answer] of answers)
      expect(answer, path).toEqual({ fromWorker: true, ok: true });
  });

  test("the worker caches no API response after a signed-in session", async ({ page }) => {
    const [traveler] = cloud.travelers();
    if (!traveler) throw new Error("no traveler");
    await page.goto("/");
    await signInAs(page, traveler);
    await takeControl(page);

    const me = page.waitForResponse((res) => new URL(res.url()).pathname === "/v1/me");
    await page.reload();
    expect((await me).status()).toBe(200);
    await expect(page.getByText("No trips yet")).toBeVisible();
    expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);

    const cached = await page.evaluate(async () => {
      const paths: string[] = [];
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const { url } of await cache.keys()) paths.push(new URL(url).pathname);
      }
      return paths;
    });
    expect(cached).toContain("/index.html");
    expect(cached.filter((path) => /^\/v1(?:\/|$)/.test(path))).toEqual([]);
  });
});
