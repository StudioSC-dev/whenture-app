import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import { tokens } from "@whenture/tokens";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { TripList } from "../src/api/trips.ts";
import { uuidv7 } from "../src/routes/trips/ids.ts";
import { read } from "../test/helpers/files.ts";
import { FIRST_VIEW_FONTS, fontName } from "../test/helpers/first-paint.ts";
import { webRoot } from "../test/helpers/paths.ts";
import { accountButton, cloud, startSignIn, type Traveler } from "./helpers.ts";
import { tripTravelers } from "./trip-travelers.ts";
import { exampleTrip, newBooking, newStop, OtherDevice } from "./trips/support.ts";

/*
 * The look of the cloud build: fonts, scales, corners, the library's field colours and motion, read
 * from the browser. e2e/look.spec.ts does the same for the home build. Probes are elements added to
 * the running app, so they meet the built stylesheet and nothing else.
 */

const SCHEMES = ["light", "dark"] as const;
type Scheme = (typeof SCHEMES)[number];

test.use({ viewport: { width: 1280, height: 800 } });

/** Puts markup in a holder at the end of the page, on top of the app, and answers with the holder. */
async function probe(page: Page, markup: string): Promise<Locator> {
  await page.evaluate((html) => {
    document.getElementById("probe")?.remove();
    const holder = document.createElement("div");
    holder.id = "probe";
    holder.style.cssText = "position:fixed;inset:0 auto auto 0;z-index:9999;width:320px";
    holder.innerHTML = html;
    document.body.append(holder);
  }, markup);
  return page.locator("#probe");
}

async function openSignedOut(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Continue to sign-in" })).toBeVisible();
}

async function signIn(page: Page, traveler: Traveler): Promise<void> {
  await page.goto("/");
  await startSignIn(page);
  await page.getByRole("button", { name: `Sign in as ${traveler.name}` }).click();
  await expect(accountButton(page)).toBeVisible();
}

function css(target: Locator, property: string, pseudo?: string): Promise<string> {
  return target.evaluate(
    (element, [name, part]) => getComputedStyle(element, part).getPropertyValue(name ?? ""),
    [property, pseudo] as const,
  );
}

/** `#RRGGBB` as the browser reports a computed colour. */
function rgb(hex: string): string {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255})`;
}

/** The pixel left after painting each colour over the one before it. */
function painted(page: Page, ...colours: string[]): Promise<number[]> {
  return page.evaluate((layers) => {
    const context = document.createElement("canvas").getContext("2d");
    if (!context) throw new Error("no canvas");
    for (const layer of layers) {
      context.fillStyle = layer;
      context.fillRect(0, 0, 1, 1);
    }
    return [...context.getImageData(0, 0, 1, 1).data];
  }, colours);
}

/** The pixel settles on a colour, give or take the rounding of one step in each channel. */
async function expectSamePixel(
  pixel: () => Promise<number[]>,
  expected: number[],
  message: string,
): Promise<void> {
  await expect(async () => {
    const actual = await pixel();
    const apart = actual.map((channel, index) => Math.abs(channel - (expected[index] ?? 0)));
    expect(Math.max(...apart), `${message}: ${actual} is not ${expected}`).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 5_000 });
}

/** The classes that no rule of the page's stylesheets selects. */
function classesWithoutRule(page: Page, names: string[]): Promise<string[]> {
  return page.evaluate((wanted) => {
    const selectors: string[] = [];
    const collect = (rules: CSSRuleList) => {
      for (const rule of rules) {
        if (rule instanceof CSSStyleRule) selectors.push(rule.selectorText);
        if ("cssRules" in rule) collect(rule.cssRules as CSSRuleList);
      }
    };
    for (const sheet of document.styleSheets) collect(sheet.cssRules);
    const text = `${selectors.join(" ")} `;
    return wanted.filter((name) => {
      const selector = `.${CSS.escape(name)}`;
      for (let at = text.indexOf(selector); at >= 0; at = text.indexOf(selector, at + 1)) {
        if (!/[\w\\-]/.test(text[at + selector.length] ?? "")) return false;
      }
      return true;
    });
  }, names);
}

/** The fonts that paint an element's text, with how many glyphs each paints. */
async function platformFonts(
  page: Page,
  selector: string,
): Promise<{ postScriptName: string; glyphCount: number }[]> {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    const { root } = await session.send("DOM.getDocument");
    const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
    return fonts.map(({ postScriptName, glyphCount }) => ({ postScriptName, glyphCount }));
  } finally {
    await session.detach();
  }
}

/** The font files a page requests, by name, from now on. */
function trackFonts(page: Page): string[] {
  const names: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "font") names.push(fontName(new URL(request.url()).pathname));
  });
  return names;
}

test.describe("fonts and scales", () => {
  /** Every utility app.css names for these tests. */
  const PROBE_UTILITIES = [
    "h-ctl",
    "text-hero",
    "shadow-e1",
    "shadow-e3",
    "transition",
    "text-muted-foreground",
    "rounded-xs",
    "rounded-sm",
    "rounded-md",
    "rounded-lg",
    "rounded-xl",
    "rounded-2xl",
    "rounded-3xl",
    "rounded-4xl",
    "rounded-t-3xl",
    "rounded-full",
  ];
  const SHADOWS = {
    e1: { light: "0 1px 2px #1F1F1E14, 0 1px 1px #1F1F1E0A", dark: "0 1px 2px #00000066" },
    e3: {
      light: "0 16px 44px #1F1F1E33, 0 2px 6px #1F1F1E14",
      dark: "0 16px 44px #000000A6, 0 2px 6px #00000066",
    },
  };

  test("the base fonts, control height, hero size, shadows, transition defaults and tabular figures compute to the scales", async ({
    page,
  }) => {
    await openSignedOut(page);
    expect(await classesWithoutRule(page, PROBE_UTILITIES)).toEqual([]);
    expect(await classesWithoutRule(page, ["rounded-5xl"])).toEqual(["rounded-5xl"]);

    const probes = await probe(
      page,
      `<h1>Title</h1><input><button>Go</button>
       <p style="font-family: 'Never Declared'">Other</p>
       <div class="h-ctl"></div><div class="text-hero">Hero</div>
       <div class="shadow-e1"></div><div class="shadow-e3"></div><div data-plain></div>
       <div class="transition"></div><span class="num">12,500</span>`,
    );
    for (const target of [
      page.locator("body"),
      ...["h1", "input", "button"].map((t) => probes.locator(t)),
    ])
      expect(await css(target, "font-family")).toMatch(/^"IBM Plex Sans"/);
    expect(await css(probes.locator("p"), "font-family")).not.toMatch(/^"IBM Plex Sans"/);

    await expect(probes.locator(".h-ctl")).toHaveCSS("height", "44px");
    const hero = probes.locator(".text-hero");
    await expect(hero).toHaveCSS("font-size", "44px");
    expect(Number.parseFloat(await css(hero, "line-height"))).toBeCloseTo(47.96, 2);

    const layers = async (target: Locator) =>
      (await css(target, "box-shadow"))
        .split(/,\s*(?=rgb)/)
        .filter((layer) => layer !== "rgba(0, 0, 0, 0) 0px 0px 0px 0px");
    for (const scheme of SCHEMES) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const name of ["e1", "e3"] as const) {
        const plain = probes.locator("[data-plain]");
        await plain.evaluate((element, shadow) => {
          element.setAttribute("style", `box-shadow: ${shadow}`);
        }, SHADOWS[name][scheme]);
        const expected = await layers(plain);
        expect(expected).toHaveLength(SHADOWS[name][scheme].split(", ").length);
        expect(await layers(probes.locator(`.shadow-${name}`)), `${name} ${scheme}`).toEqual(
          expected,
        );
      }
    }

    const moving = probes.locator(".transition");
    await expect(moving).toHaveCSS("transition-duration", "0.15s");
    await expect(moving).toHaveCSS("transition-timing-function", "cubic-bezier(0.4, 0, 0.2, 1)");
    const figures = probes.locator(".num");
    await expect(figures).toHaveCSS("font-variant-numeric", "tabular-nums");
    await expect(figures).toHaveCSS("white-space", "nowrap");
  });

  test("the peso sign paints in IBM Plex Sans", async ({ page }) => {
    await openSignedOut(page);
    const requested = trackFonts(page);
    await probe(
      page,
      `<p style="font-weight:400">₱12,500</p><p style="font-weight:600">₱12,500</p>
       <p><span id="peso-400" style="font-weight:400">₱</span></p>
       <p><span id="peso-600" style="font-weight:600">₱</span></p>
       <p><span id="other" style="font-family:'Never Declared'">₱</span></p>`,
    );
    await expect
      .poll(() => requested.filter((name) => name.includes("latin-ext")).sort())
      .toEqual(["ibm-plex-sans-latin-ext-400-normal", "ibm-plex-sans-latin-ext-600-normal"]);
    await page.evaluate(() => document.fonts.ready);

    const regular = [{ postScriptName: "IBMPlexSans-Regular", glyphCount: 1 }];
    const semibold = [{ postScriptName: "IBMPlexSans-SemiBold", glyphCount: 1 }];
    await expect.poll(() => platformFonts(page, "#peso-400")).toEqual(regular);
    await expect.poll(() => platformFonts(page, "#peso-600")).toEqual(semibold);
    // The two controls: a family nobody declared, and the other weight's name
    expect((await platformFonts(page, "#other"))[0]?.postScriptName).not.toMatch(/^IBMPlexSans/);
    expect(await platformFonts(page, "#peso-400")).not.toEqual(semibold);
  });
});

test.describe("first view", () => {
  /** Opens a first view in a browser that has nothing cached, and lists the fonts it requests. */
  async function firstViewFonts(
    browser: Browser,
    url: string,
    ready: (page: Page) => Locator,
    storageState?: Awaited<ReturnType<ReturnType<Page["context"]>["storageState"]>>,
  ): Promise<string[]> {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      colorScheme: "light",
      serviceWorkers: "block",
      ...(storageState ? { storageState } : {}),
    });
    try {
      const page = await context.newPage();
      const requested = trackFonts(page);
      await page.goto(url);
      await expect(ready(page)).toBeVisible();
      await page.waitForLoadState("networkidle");
      await page.evaluate(() => document.fonts.ready);
      return [...new Set(requested)].sort();
    } finally {
      await context.close();
    }
  }

  test("the first view requests exactly its listed font files", async ({ browser, page }) => {
    const builds = [
      ["cloud", cloud.appUrl()],
      ["cloud-dev", cloud.devAppUrl()],
    ] as const;
    for (const [build, url] of builds) {
      const fonts = await firstViewFonts(browser, url, (view) =>
        view.getByRole("button", { name: "Continue to sign-in" }),
      );
      expect(fonts, `${build}, signed out`).toEqual([...FIRST_VIEW_FONTS[build]["signed-out"]]);
    }

    // The same two trips for both builds, which share the API's database and the session cookie
    await signIn(page, tripTravelers().everyday);
    const send = async (path: string, data: unknown) => {
      const res = await page.request.post(`${cloud.appUrl()}${path}`, {
        headers: { Origin: cloud.appUrl(), "Idempotency-Key": uuidv7() },
        data,
      });
      expect(res.ok(), await res.text()).toBe(true);
    };
    const trips = [
      { id: uuidv7(), title: "Spring in Tokyo", startDate: "2027-04-03", endDate: "2027-04-10" },
      { id: uuidv7(), title: "Autumn in Osaka", startDate: "2027-10-04", endDate: "2027-10-12" },
    ];
    try {
      for (const trip of trips) await send("/v1/trips", trip);
      const session = await page.context().storageState();
      for (const [build, url] of builds) {
        const fonts = await firstViewFonts(
          browser,
          url,
          (view) => view.getByRole("heading", { name: "Spring in Tokyo" }),
          session,
        );
        expect(fonts, `${build}, trips`).toEqual([...FIRST_VIEW_FONTS[build].trips]);
      }
    } finally {
      for (const { id } of trips)
        await send(`/v1/trips/${id}/changes`, { changes: [{ type: "trip.delete" }] });
    }
  });
});

test.describe("corners", () => {
  test("rounded steps compute to 12 px and pills stay round", async ({ page }) => {
    await signIn(page, tripTravelers().fresh);
    const steps = ["sm", "md", "lg", "xl", "2xl", "3xl", "4xl"];
    const probes = await probe(
      page,
      [...steps, "t-3xl", "xs", "full"]
        .map((step) => `<div class="rounded-${step}" style="width:80px;height:40px"></div>`)
        .join(""),
    );
    for (const step of steps)
      await expect(probes.locator(`.rounded-${step}`)).toHaveCSS("border-radius", "12px");
    const side = probes.locator(".rounded-t-3xl");
    await expect(side).toHaveCSS("border-top-left-radius", "12px");
    await expect(side).toHaveCSS("border-top-right-radius", "12px");
    await expect(side).toHaveCSS("border-bottom-left-radius", "0px");
    await expect(probes.locator(".rounded-xs")).toHaveCSS("border-radius", "2px");
    expect(
      Number.parseFloat(await css(probes.locator(".rounded-full"), "border-top-left-radius")),
    ).toBeGreaterThan(40);

    // The screens as they are: the trips list, then the new-trip form
    const id = uuidv7();
    await page.route(
      (url) => url.pathname === "/v1/trips",
      async (route) => {
        const response = await route.fetch();
        const list = (await response.json()) as TripList;
        const trip = { id, title: "Spring in Tokyo", status: "planning" };
        const dates = { startDate: "2027-04-03", endDate: "2027-04-10" };
        await route.fulfill({ response, json: { ...list, trips: [{ ...trip, ...dates }] } });
      },
    );
    await page.goto("/");
    const card = page.getByRole("list", { name: "Your trips" }).getByRole("link");
    await expect(card).toHaveCSS("border-radius", "12px");
    const newTrip = page.getByRole("link", { name: "New trip" });
    await expect(newTrip).toHaveCSS("border-radius", "12px");
    await newTrip.click();
    for (const field of ["Title", "First day", "Last day"])
      await expect(page.getByLabel(field)).toHaveCSS("border-radius", "12px");
    await expect(page.getByRole("combobox", { name: "Time zone" })).toHaveCSS(
      "border-radius",
      "12px",
    );
    await expect(page.getByRole("button", { name: "Create trip" })).toHaveCSS(
      "border-radius",
      "12px",
    );
  });
});

test.describe("library colours", () => {
  /** The library as the app builds it, rendered to markup. */
  async function libraryMarkup() {
    const server = await createServer({
      configFile: false,
      root: webRoot,
      logLevel: "error",
      appType: "custom",
      server: { middlewareMode: true, ws: false },
      optimizeDeps: { noDiscovery: true },
      resolve: { alias: { "@": `${webRoot}src` } },
    });
    try {
      const load = <T>(file: string) => server.ssrLoadModule(`/src/${file}`) as Promise<T>;
      const { Input } =
        await load<typeof import("../src/components/ui/input.tsx")>("components/ui/input.tsx");
      const { buttonVariants } = await load<typeof import("../src/components/ui/button.tsx")>(
        "components/ui/button.tsx",
      );
      const { InputGroup, InputGroupInput } = await load<
        typeof import("../src/components/ui/input-group.tsx")
      >("components/ui/input-group.tsx");
      const { RadioGroup, RadioGroupItem } = await load<
        typeof import("../src/components/ui/radio-group.tsx")
      >("components/ui/radio-group.tsx");
      return {
        invalidRadio: renderToStaticMarkup(
          createElement(
            RadioGroup,
            { "aria-label": "Class", defaultValue: "economy", isInvalid: true },
            createElement(RadioGroupItem, { value: "economy" }),
          ),
        ),
        input: renderToStaticMarkup(createElement(Input)),
        disabledInvalid: renderToStaticMarkup(
          createElement(Input, { disabled: true, "aria-invalid": true }),
        ),
        secondary: buttonVariants({ variant: "secondary" }),
        group: renderToStaticMarkup(
          createElement(InputGroup, null, createElement(InputGroupInput)),
        ),
      };
    } finally {
      await server.close();
    }
  }

  /** The system's scheme, the class on <html>, and the theme that must win. */
  const SETUPS = [
    { system: "light", root: "", theme: "light" },
    { system: "dark", root: "", theme: "dark" },
    { system: "dark", root: "light", theme: "light" },
    { system: "light", root: "dark", theme: "dark" },
  ] as const;

  /** Reduced motion cuts every colour change to one frame, which the readings wait for. */
  async function setUp(page: Page, { system, root }: { system: Scheme; root: string }) {
    await page.emulateMedia({ colorScheme: system, reducedMotion: "reduce" });
    await page.evaluate((name) => {
      document.documentElement.className = name;
    }, root);
  }

  const faded = (hex: string, alpha: number) => rgb(hex).replace(")", `, ${alpha})`);

  test("library field colours and focus follow the theme rule in all four set-ups", async ({
    page,
  }) => {
    const { input, disabledInvalid } = await libraryMarkup();
    await openSignedOut(page);
    const names = [input, disabledInvalid].flatMap((markup) =>
      (markup.match(/ class="([^"]*)"/)?.[1] ?? "").replaceAll("&amp;", "&").split(" "),
    );
    expect(names.length).toBeGreaterThan(50);
    expect(await classesWithoutRule(page, names)).toEqual([]);

    const probes = await probe(
      page,
      `<div class="bg-card" data-card>${input}${disabledInvalid}</div>
       <p class="text-muted-foreground">Note</p>`,
    );
    const field = probes.locator("input").first();
    const refused = probes.locator("input").last();
    for (const setup of SETUPS) {
      await setUp(page, setup);
      const { theme } = setup;
      const label = JSON.stringify(setup);
      const card = tokens.surface[theme];
      const fill = tokens.borderStrong[theme];
      const drawn = (colour: string) => painted(page, card, colour);
      await expect(probes.locator("[data-card]"), label).toHaveCSS("background-color", rgb(card));

      await field.evaluate((element) => element.blur());
      const edge = theme === "light" ? tokens.inkFaint.light : tokens.borderDashed.dark;
      await expect(field, label).toHaveCSS("border-top-color", rgb(edge));
      await expect(field, label).toHaveCSS("border-top-width", "1px");
      await expect(field, label).toHaveCSS("height", "44px");
      await expectSamePixel(
        async () => drawn(await css(field, "background-color")),
        await drawn(theme === "light" ? card : faded(fill, 0.3)),
        `${label} fill`,
      );
      await field.focus();
      await expect(field, label).toHaveCSS("border-top-color", rgb(tokens.inkMuted[theme]));

      await expectSamePixel(
        async () => drawn(await css(refused, "background-color")),
        await drawn(faded(fill, theme === "light" ? 0.5 : 0.8)),
        `${label} disabled fill`,
      );
      await expect(refused, label).toHaveCSS("opacity", "0.5");
      await expectSamePixel(
        async () => drawn(await css(refused, "border-top-color")),
        await drawn(theme === "light" ? tokens.bad.light : faded(tokens.bad.dark, 0.5)),
        `${label} invalid edge`,
      );

      const note = theme === "light" ? tokens.inkDim.light : tokens.inkMuted.dark;
      await expect(probes.locator("p"), label).toHaveCSS("color", rgb(note));
    }
  });

  test("the secondary button's hover fill mixes 5 percent foreground in both themes", async ({
    page,
  }) => {
    const { secondary } = await libraryMarkup();
    await openSignedOut(page);
    const probes = await probe(page, `<button class="${secondary}">Later</button>`);
    const button = probes.locator("button");
    for (const theme of SCHEMES) {
      await setUp(page, { system: theme, root: "" });
      const base = tokens.surfaceSunken[theme];
      await page.mouse.move(1000, 700);
      await expect(button).toHaveCSS("background-color", rgb(base));
      await button.hover();
      const mixed = `color-mix(in oklch, ${base}, ${tokens.ink[theme]} 5%)`;
      const expected = await painted(page, mixed);
      expect(expected).not.toEqual(await painted(page, base));
      await expectSamePixel(
        async () => painted(page, await css(button, "background-color")),
        expected,
        `${theme} hover`,
      );
    }
  });

  test("a chosen radio in an invalid group shows the focus edge in both themes", async ({
    page,
  }) => {
    const { invalidRadio } = await libraryMarkup();
    await openSignedOut(page);
    const probes = await probe(page, `<div class="bg-card">${invalidRadio}</div>`);
    const radio = probes.locator("[data-slot=radio-group-item][data-selected][data-invalid]");
    for (const theme of SCHEMES) {
      await setUp(page, { system: theme, root: "" });
      await radio.evaluate((element) => element.removeAttribute("data-focus-visible"));
      await expect(radio).not.toHaveCSS("border-top-color", rgb(tokens.inkMuted[theme]));
      // React Aria sets this while the keyboard is on the radio
      await radio.evaluate((element) => element.setAttribute("data-focus-visible", "true"));
      await expect(radio).toHaveCSS("border-top-color", rgb(tokens.inkMuted[theme]));
      await expect(radio).toHaveCSS("border-top-width", "1px");
      await expect(radio).toHaveCSS("border-top-style", "solid");
    }
  });

  test("a container that takes focus itself shows the focus outline in both themes", async ({
    page,
  }) => {
    const containers = [
      ["dialog", "dialog.tsx", /<DialogPrimitive[^>]*?className="([^"]+)"/],
      ["sheet", "sheet.tsx", /<SheetPrimitive[^>]*?className="([^"]+)"/],
      ["popover", "popover.tsx", /<PopoverPrimitive[^>]*?className=\{cn\(\s*"([^"]+)"/],
      ["menu", "dropdown-menu.tsx", /<MenuPrimitive[^>]*?className="([^"]+)"/],
      ["list", "select.tsx", /<ListBoxPrimitive[^>]*?className=\{cn\(\s*"([^"]+)"/],
    ] as const;
    await openSignedOut(page);
    for (const [name, file, pattern] of containers) {
      const classes = read(`${webRoot}src/components/ui/${file}`).match(pattern)?.[1];
      expect(classes, name).toBeDefined();
      const probes = await probe(
        page,
        `<div class="bg-popover"><section tabindex="-1" class="${classes}">Words</section></div>`,
      );
      const container = probes.locator("section");
      await expect(container, name).toHaveCSS("outline-style", "none");
      await page.keyboard.press("Shift");
      await container.focus();
      for (const theme of SCHEMES) {
        await setUp(page, { system: theme, root: "" });
        await expect(container, name).toHaveCSS("outline-style", "solid");
        await expect(container, name).toHaveCSS("outline-width", "2px");
        await expect(container, name).toHaveCSS("outline-color", rgb(tokens.inkMuted[theme]));
      }
    }
  });

  /**
   * How much of an element's top and bottom edge is painted in a colour, as the page shows it: the
   * smaller share of the two, 0 for an element of no height. What a parent clips doesn't count.
   */
  async function paintedEdges(page: Page, target: Locator, hex: string): Promise<number> {
    const box = await target.boundingBox();
    if (!box || box.height < 1) return 0;
    const image = (await page.screenshot({ clip: box })).toString("base64");
    const wanted = await painted(page, hex);
    const reader = await page.context().newPage();
    try {
      return await reader.evaluate(
        async ({ source, wanted }) => {
          const picture = new Image();
          picture.src = `data:image/png;base64,${source}`;
          await picture.decode();
          const { width, height } = picture;
          const context = Object.assign(document.createElement("canvas"), {
            width,
            height,
          }).getContext("2d");
          if (!context) throw new Error("no canvas");
          context.drawImage(picture, 0, 0);
          const share = (y: number) => {
            const { data } = context.getImageData(0, y, width, 1);
            let found = 0;
            for (let at = 0; at < data.length; at += 4)
              if ([0, 1, 2].every((i) => Math.abs((data[at + i] ?? 0) - (wanted[i] ?? 0)) <= 2))
                found++;
            return found / width;
          };
          return Math.min(share(0), share(height - 1));
        },
        { source: image, wanted },
      );
    } finally {
      await reader.close();
    }
  }

  test("an empty container paints its focus outline inside its clipping parent", async ({
    page,
  }) => {
    const popover = /<PopoverPrimitive[^>]*?className=\{cn\(\s*"([^"]+)"/;
    const modal = /<ModalPrimitive[^>]*?className=\{cn\(\s*"([^"]+)"/;
    const list = /<ListBoxPrimitive[^>]*?className=\{cn\(\s*"([^"]+)"/;
    const menu = /<MenuPrimitive[^>]*?className="([^"]+)"/;
    const sheet = /<SheetPrimitive[^>]*?className="([^"]+)"/;
    const containers = [
      ["list", "select.tsx", popover, "", list],
      ["menu", "dropdown-menu.tsx", popover, "", menu],
      ["top sheet", "sheet.tsx", modal, "top", sheet],
      ["bottom sheet", "sheet.tsx", modal, "bottom", sheet],
    ] as const;
    await openSignedOut(page);
    for (const [name, file, parent, side, child] of containers) {
      const text = read(`${webRoot}src/components/ui/${file}`);
      const [outer, inner] = [text.match(parent)?.[1], text.match(child)?.[1]];
      expect(outer, name).toBeDefined();
      expect(inner, name).toBeDefined();
      const probes = await probe(
        page,
        `<div data-side="${side}" class="${outer}">
           <section tabindex="-1" data-empty="true" class="${inner}"></section></div>`,
      );
      const container = probes.locator("section");
      await page.keyboard.press("Shift");
      await container.focus();
      for (const theme of SCHEMES) {
        await setUp(page, { system: theme, root: "" });
        // Rounded corners of the parent take a little off each end
        await expect
          .poll(() => paintedEdges(page, container, tokens.inkMuted[theme]), `${name}, ${theme}`)
          .toBeGreaterThan(0.8);
      }
    }
  });

  test("a sheet keeps its own height when it holds content and a height for the outline when it holds only the close button", async ({
    page,
  }) => {
    const modal = /<ModalPrimitive[^>]*?className=\{cn\(\s*"([^"]+)"/;
    const sheet = /<SheetPrimitive[^>]*?className="([^"]+)"/;
    const text = read(`${webRoot}src/components/ui/sheet.tsx`);
    const [outer, inner] = [text.match(modal)?.[1], text.match(sheet)?.[1]];
    expect(outer).toBeDefined();
    expect(inner).toBeDefined();
    await openSignedOut(page);
    for (const side of ["top", "bottom"]) {
      const heightOf = async (children: string) => {
        const probes = await probe(
          page,
          `<div data-side="${side}" class="${outer}">
             <section class="${inner}">${children}</section></div>`,
        );
        return (await probes.locator("section").boundingBox())?.height;
      };
      expect(await heightOf('<div style="height: 8px"></div>'), `${side}, one 8 px child`).toBe(8);
      expect(
        await heightOf('<button data-slot="sheet-close" class="absolute top-3 right-3"></button>'),
        `${side}, only the close button`,
      ).toBeGreaterThanOrEqual(4);
    }
  });

  test("the combobox popover's search field has the full input edge in both themes", async ({
    page,
  }) => {
    const { group } = await libraryMarkup();
    const popover = read(`${webRoot}src/components/ui/combobox.tsx`).match(
      /"([^"]*\*:data-\[slot=input-group\]:border-input [^"]*)"/,
    )?.[1];
    expect(popover).toBeDefined();
    await openSignedOut(page);
    const probes = await probe(
      page,
      `<div data-slot="combobox-content" class="${popover}">${group}</div>`,
    );
    const field = probes.locator("[data-slot=input-group]");
    for (const theme of SCHEMES) {
      await setUp(page, { system: theme, root: "" });
      const edge = theme === "light" ? tokens.inkFaint.light : tokens.borderDashed.dark;
      await expect(field).toHaveCSS("border-top-color", rgb(edge));
      await expect(field).toHaveCSS("border-top-width", "1px");
      const surface = tokens.surface[theme];
      await expectSamePixel(
        async () => painted(page, surface, await css(field, "background-color")),
        await painted(page, surface, faded(tokens.borderStrong[theme], 0.3)),
        `${theme} fill`,
      );
    }
  });
});

test.describe("motion", () => {
  /** One element that moves for longer than it may, by its own style and through `::before`. */
  async function movingProbe(page: Page): Promise<Locator> {
    await openSignedOut(page);
    await page.addStyleTag({
      content: `@keyframes probe-turn { to { rotate: 360deg } }
        #moving::before, #moving::after { content: "";
          animation: probe-turn 2s infinite; transition: opacity 300ms }`,
    });
    const probes = await probe(
      page,
      `<div id="moving" style="animation: probe-turn 2s infinite; transition: opacity 300ms;
        scroll-behavior: smooth">Moving</div>`,
    );
    return probes.locator("#moving");
  }
  const seconds = (value: string) => Number.parseFloat(value);

  test("reduced motion cuts CSS animations and transitions, including pseudo-elements, to one short run", async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const moving = await movingProbe(page);
    for (const part of [undefined, "::before", "::after"]) {
      expect(seconds(await css(moving, "animation-duration", part)), part).toBeCloseTo(0.00001, 8);
      expect(seconds(await css(moving, "transition-duration", part)), part).toBeCloseTo(0.00001, 8);
      expect(await css(moving, "animation-iteration-count", part), part).toBe("1");
    }
    await expect(moving).toHaveCSS("scroll-behavior", "auto");
    // An element with no transition of its own still changes at once, not a frame later
    const changed = await moving.evaluate((element) => {
      const plain = document.createElement("p");
      element.append(plain);
      const colours = ["rgb(255, 0, 0)", "rgb(0, 0, 255)"].map((colour) => {
        plain.style.color = colour;
        return getComputedStyle(plain).color;
      });
      plain.remove();
      return colours;
    });
    expect(changed).toEqual(["rgb(255, 0, 0)", "rgb(0, 0, 255)"]);
    await expect
      .poll(() => moving.evaluate((element) => element.getAnimations({ subtree: true }).length))
      .toBe(0);
  });

  test("without reduced motion, transitions keep their length", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const moving = await movingProbe(page);
    for (const part of [undefined, "::before", "::after"]) {
      expect(await css(moving, "transition-duration", part), part).toBe("0.3s");
      expect(await css(moving, "animation-duration", part), part).toBe("2s");
      expect(await css(moving, "animation-iteration-count", part), part).toBe("infinite");
    }
    await expect(moving).toHaveCSS("scroll-behavior", "smooth");
  });
});

/** The system's scheme, with reduced motion so colours change at once; then two frames. */
async function applyScheme(page: Page, scheme: Scheme): Promise<void> {
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  await expect(page.locator("body")).toHaveCSS("background-color", rgb(tokens.page[scheme]));
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

test.describe("edges", () => {
  /** The library parts whose edges name no colour of their own, rendered as the app builds them. */
  async function edgeMarkup() {
    const server = await createServer({
      configFile: false,
      root: webRoot,
      logLevel: "error",
      appType: "custom",
      server: { middlewareMode: true, ws: false },
      optimizeDeps: { noDiscovery: true },
      resolve: { alias: { "@": `${webRoot}src` } },
    });
    try {
      const load = <T>(file: string) => server.ssrLoadModule(`/src/${file}`) as Promise<T>;
      const { CardFooter } =
        await load<typeof import("../src/components/ui/card.tsx")>("components/ui/card.tsx");
      const { DialogFooter } = await load<typeof import("../src/components/ui/dialog.tsx")>(
        "components/ui/dialog.tsx",
      );
      const { Empty } =
        await load<typeof import("../src/components/ui/empty.tsx")>("components/ui/empty.tsx");
      return {
        cardFooter: renderToStaticMarkup(createElement(CardFooter, null, "Footer")),
        dialogFooter: renderToStaticMarkup(createElement(DialogFooter, null, "Footer")),
        empty: renderToStaticMarkup(createElement(Empty, { className: "border" }, "Nothing")),
      };
    } finally {
      await server.close();
    }
  }

  const SIDES = ["top", "right", "bottom", "left"] as const;
  const EDGE_OF = { t: "top", r: "right", b: "bottom", l: "left" } as const;

  /** An edge is in the border colour, and the text colour beside it, which it once took, is not. */
  async function expectBorderEdge(target: Locator, side: string, scheme: Scheme, what: string) {
    const border = rgb(tokens.border[scheme]);
    expect(Number.parseFloat(await css(target, `border-${side}-width`)), what).toBeGreaterThan(0);
    await expect(target, what).toHaveCSS(`border-${side}-color`, border);
    await expect(target, what).not.toHaveCSS("color", border);
  }

  test("library edges with no colour of their own draw in the border colour in both themes", async ({
    page,
  }) => {
    const { cardFooter, dialogFooter, empty } = await edgeMarkup();
    const sheet = read(`${webRoot}src/components/ui/sheet.tsx`).match(
      /<ModalPrimitive[^>]*?className=\{cn\(\s*"([^"]+)"/,
    )?.[1];
    expect(sheet).toBeDefined();
    const sheetEdges = Object.fromEntries(
      [
        ...(sheet ?? "").matchAll(/data-\[side=(top|right|bottom|left)\]:border-([trbl])(?=\s|$)/g),
      ].map(([, side, edge]) => [side, EDGE_OF[edge as keyof typeof EDGE_OF]]),
    );
    expect(Object.keys(sheetEdges).sort()).toEqual([...SIDES].sort());

    await openSignedOut(page);
    const probes = await probe(
      page,
      `<div data-card-footer>${cardFooter}</div><div data-dialog-footer>${dialogFooter}</div>
       ${empty}
       ${SIDES.map((side) => `<div data-sheet data-side="${side}" class="${sheet}"></div>`).join("")}`,
    );
    for (const scheme of SCHEMES) {
      await applyScheme(page, scheme);
      expect(rgb(tokens.border[scheme])).not.toBe(rgb(tokens.ink[scheme]));
      await expectBorderEdge(
        probes.locator("[data-card-footer] > [data-slot=card-footer]"),
        "top",
        scheme,
        `card footer, ${scheme}`,
      );
      await expectBorderEdge(
        probes.locator("[data-dialog-footer] > [data-slot=dialog-footer]"),
        "top",
        scheme,
        `dialog footer, ${scheme}`,
      );
      for (const side of SIDES) {
        const edge = sheetEdges[side] ?? "";
        await expectBorderEdge(
          probes.locator(`[data-sheet][data-side=${side}]`),
          edge,
          scheme,
          `sheet ${side}, ${scheme}`,
        );
        await expectBorderEdge(
          probes.locator("[data-slot=empty]"),
          side,
          scheme,
          `empty ${side}, ${scheme}`,
        );
        await expect(probes.locator("[data-slot=empty]")).toHaveCSS(
          `border-${side}-style`,
          "dashed",
        );
      }
    }
  });

  /** Every edge of a nonzero width inside `scope`: its element's place, its side and its colour. */
  function edgeColours(page: Page, scope: string): Promise<string[]> {
    return page.evaluate((selector) => {
      const found: string[] = [];
      const elements = [...document.querySelectorAll(selector)].flatMap((root) => [
        root,
        ...root.querySelectorAll("*"),
      ]);
      elements.forEach((element, index) => {
        const style = getComputedStyle(element);
        for (const side of ["top", "right", "bottom", "left"]) {
          if (Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0)
            found.push(
              `${index} ${element.tagName.toLowerCase()} ${side} ${style.getPropertyValue(`border-${side}-color`)}`,
            );
        }
      });
      return found;
    }, scope);
  }

  /** The app's base rule undone: edges with no colour of their own back in the text colour. */
  const REVERT = `@layer base { *, ::after, ::before, ::backdrop, ::file-selector-button {
    border-color: currentColor; } }`;

  /** Every edge inside `scope` keeps its colour when the base rule is undone; a probe's does not. */
  async function expectEdgesUnchanged(page: Page, screen: string, scope: string): Promise<void> {
    const probes = await probe(page, `<div data-edge-probe class="border-t">Probe</div>`);
    const control = probes.locator("[data-edge-probe]");
    for (const scheme of SCHEMES) {
      await applyScheme(page, scheme);
      const label = `${screen}, ${scheme}`;
      const before = await edgeColours(page, scope);
      expect(before.length, `${label}: bordered elements`).toBeGreaterThan(0);
      await expect(control, label).toHaveCSS("border-top-color", rgb(tokens.border[scheme]));
      const revert = await page.addStyleTag({ content: REVERT });
      try {
        await expect(control, `${label}: the revert takes`).toHaveCSS(
          "border-top-color",
          rgb(tokens.ink[scheme]),
        );
        await page.evaluate(
          () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
        );
        expect(await edgeColours(page, scope), label).toEqual(before);
      } finally {
        await revert.evaluate((node) => node.parentNode?.removeChild(node));
      }
    }
  }

  test("the base border colour changes no edge on today's screens", async ({ page }) => {
    await signIn(page, tripTravelers().everyday);
    const device = new OtherDevice(page);
    const id = await device.create(exampleTrip({ title: "Edges trip" }));
    try {
      await device.change(id, newStop("Edges stop"), newBooking("Edges flight"));

      await page.goto("/");
      await expect(page.getByRole("heading", { name: "Edges trip" })).toBeVisible();
      await expectEdgesUnchanged(page, "trips list", "main");

      await page.goto(`/trips/${id}?day=2027-10-05`);
      await expect(page.getByTestId("stop")).toHaveCount(1);
      await expectEdgesUnchanged(page, "trip plan", "main");
      await page.getByRole("button", { name: "Add stop" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await expectEdgesUnchanged(page, "stop sheet", "[role=dialog]");

      await page.goto(`/trips/${id}/bookings`);
      await expect(page.getByTestId("booking")).toHaveCount(1);
      await expectEdgesUnchanged(page, "bookings", "main");

      await page.goto("/trips/new");
      await expect(page.getByLabel("Title")).toBeVisible();
      await expectEdgesUnchanged(page, "new-trip form", "main");
    } finally {
      await device.change(id, { type: "trip.delete" });
    }
  });
});

test.describe("Whenture's parts", () => {
  const KIND_COLOURS = {
    flight: ["infoTint", "info"],
    stay: ["ideaTint", "idea"],
    train: ["goodTint", "good"],
    activity: ["visitTint", "visit"],
    food: ["warnTint", "warn"],
    sight: ["surfaceSunken", "inkSoft"],
    walk: ["surfaceSunken", "inkSoft"],
  } as const;
  const CHIPS = [
    ["trip", "booked", "Booked", "goodTint"],
    ["trip", "idea", "Idea", "ideaTint"],
    ["trip", "past", "Past", "surfaceSunken"],
    ["trip", "planning", "Planning", "infoTint"],
    ["booking", "confirmed", "Confirmed", "goodTint"],
    ["booking", "unconfirmed", "Not confirmed yet", "warnTint"],
  ] as const;
  const FIRST_LINES = [0.52, 0.38, 0.61, 0.45, 0.56];
  const faded = (hex: string, alpha: number) => rgb(hex).replace(")", `, ${alpha})`);

  /** Every part, rendered to markup as the app builds it. */
  async function partsMarkup(): Promise<Record<string, string>> {
    const server = await createServer({
      configFile: false,
      root: webRoot,
      logLevel: "error",
      appType: "custom",
      server: { middlewareMode: true, ws: false },
      optimizeDeps: { noDiscovery: true },
      resolve: { alias: { "@": `${webRoot}src` } },
    });
    try {
      const load = <T>(file: string) =>
        server.ssrLoadModule(`/src/components/whenture/${file}`) as Promise<T>;
      type Parts = typeof import("../src/components/whenture/Mark.tsx") &
        typeof import("../src/components/whenture/Panel.tsx") &
        typeof import("../src/components/whenture/EmptyBlock.tsx") &
        typeof import("../src/components/whenture/ErrorBlock.tsx") &
        typeof import("../src/components/whenture/Hero.tsx") &
        typeof import("../src/components/whenture/KindTile.tsx") &
        typeof import("../src/components/whenture/StatusChip.tsx") &
        typeof import("../src/components/whenture/ListRow.tsx") &
        typeof import("../src/components/whenture/SkeletonRows.tsx");
      const parts = Object.assign(
        {},
        ...(await Promise.all(
          [
            "Mark.tsx",
            "Panel.tsx",
            "EmptyBlock.tsx",
            "ErrorBlock.tsx",
            "Hero.tsx",
            "KindTile.tsx",
            "StatusChip.tsx",
            "ListRow.tsx",
            "SkeletonRows.tsx",
          ].map((file) => load<Partial<Parts>>(file)),
        )),
      ) as Parts;
      const { CompassIcon } = (await server.ssrLoadModule(
        "@phosphor-icons/react",
      )) as typeof import("@phosphor-icons/react");
      const html = renderToStaticMarkup;
      const h = createElement;
      const act = h("button", { type: "button", "data-action": "" }, "Act");
      return {
        markOnDark: html(h(parts.Mark)),
        markOffDark: html(h(parts.Mark, { onDark: false })),
        panelFull: html(
          h(parts.Panel, { title: "Title", sub: "A line", action: act, children: "Body" }),
        ),
        panelPlain: html(h(parts.Panel, { title: "Title", children: "Body" })),
        panelBare: html(h(parts.Panel, { children: "Body" })),
        empty: html(
          h(parts.EmptyBlock, { icon: CompassIcon, title: "Empty", text: "Words.", children: act }),
        ),
        emptyPlain: html(
          h(parts.EmptyBlock, { icon: CompassIcon, title: "Empty", text: "Words." }),
        ),
        error: html(h(parts.ErrorBlock, { what: "your trips", onRetry: () => undefined })),
        hero: html(h(parts.Hero, { children: "Hero" })),
        tiles: Object.keys(KIND_COLOURS)
          .map((kind) => html(h(parts.KindTile, { kind: kind as keyof typeof KIND_COLOURS, n: 3 })))
          .join(""),
        chips: CHIPS.map(([which, status]) =>
          which === "trip"
            ? html(h(parts.TripChip, { status: status as "booked" }))
            : html(h(parts.StatusChip, { status: status as "confirmed" })),
        ).join(""),
        rows: html(
          h(
            "div",
            { "data-rows": "" },
            ...["One", "Two"].map((body) =>
              h(parts.ListRow, {
                key: body,
                lead: h("span", { "data-lead": "" }, "L"),
                trail: h("span", { "data-trail": "" }, "T"),
                children: body,
              }),
            ),
          ),
        ),
        skeleton: html(h(parts.SkeletonRows)),
        skeletonFive: html(h(parts.SkeletonRows, { n: 5, tile: false })),
      };
    } finally {
      await server.close();
    }
  }

  test("Whenture's parts render as drawn in both themes", async ({ page }) => {
    // A vite server renders nine parts, then two themes of reads: more than the usual 30 s under load
    test.setTimeout(60_000);
    const markup = await partsMarkup();
    await openSignedOut(page);
    const probes = await probe(
      page,
      `${Object.entries(markup)
        .map(([name, html]) => `<div data-probe="${name}">${html}</div>`)
        .join("")}<div data-plain-fill>Plain</div>`,
    );
    const at = (name: string) => probes.locator(`[data-probe="${name}"]`);
    const size = async (target: Locator) => {
      const box = await target.boundingBox();
      return [box?.width, box?.height];
    };
    const fill = (target: Locator) => css(target, "background-color");

    for (const scheme of SCHEMES) {
      await applyScheme(page, scheme);
      const label = (what: string) => `${what}, ${scheme}`;
      const plain = await fill(probes.locator("[data-plain-fill]"));

      // The mark, on dark and off dark
      for (const [name, text, tile] of [
        ["markOnDark", tokens.bannerInk[scheme], undefined],
        ["markOffDark", tokens.ink[scheme], tokens.ink[scheme]],
      ] as const) {
        const square = at(name).locator("[data-whenture=mark] > span").first();
        const word = at(name).locator("[data-whenture=mark] > span").last();
        expect(await size(square), label(name)).toEqual([36, 36]);
        await expect(square, label(name)).toHaveCSS("border-radius", "12px");
        await expect(square.locator("svg"), label(name)).toHaveCount(1);
        await expect(word, label(name)).toHaveText("Whenture");
        await expect(word, label(name)).toHaveCSS("font-size", "18px");
        await expect(word, label(name)).toHaveCSS("font-weight", "600");
        await expect(word, label(name)).toHaveCSS("color", rgb(text));
        if (tile) await expect(square, label(name)).toHaveCSS("background-color", rgb(tile));
        else
          await expectSamePixel(
            async () => painted(page, tokens.banner[scheme], await fill(square)),
            await painted(page, tokens.banner[scheme], faded(tokens.bannerInk[scheme], 0.12)),
            label("mark tile on dark"),
          );
      }

      // The panel, with and without its optional parts
      const header = at("panelFull").locator("[data-whenture=panel-header]");
      expect((await header.boundingBox())?.height, label("panel header")).toBeGreaterThanOrEqual(
        64,
      );
      await expect(header).toHaveCSS("border-bottom-width", "1px");
      await expect(header).toHaveCSS("border-bottom-color", rgb(tokens.border[scheme]));
      await expect(header).not.toHaveCSS("color", rgb(tokens.border[scheme]));
      await expect(header.locator("h2")).toHaveText("Title");
      await expect(header.locator("h2")).toHaveCSS("font-size", "18px");
      await expect(header.locator("h2")).toHaveCSS("font-weight", "600");
      await expect(header.locator("p")).toHaveText("A line");
      await expect(header.locator("[data-action]")).toHaveCount(1);
      const plainHeader = at("panelPlain").locator("[data-whenture=panel-header]");
      await expect(plainHeader.locator("h2")).toHaveText("Title");
      await expect(plainHeader.locator("p")).toHaveCount(0);
      await expect(plainHeader.locator("[data-action]")).toHaveCount(0);
      await expect(at("panelBare").locator("[data-whenture=panel-header]")).toHaveCount(0);
      await expect(at("panelBare").locator("[data-whenture=panel-body]")).toHaveText("Body");

      // The empty block, with and without actions
      const empty = at("empty").locator("[data-slot=empty]");
      for (const side of ["top", "right", "bottom", "left"])
        await expect(empty, label(`empty ${side}`)).toHaveCSS(`border-${side}-width`, "0px");
      await expect(empty).toHaveCSS("padding-top", "48px");
      const words = empty.locator("[data-slot=empty-description]");
      await expect(words).toHaveCSS("font-size", "16px");
      await expect(words).toHaveCSS("color", rgb(tokens.inkDim[scheme]));
      await expect(empty.locator("[data-slot=empty-icon] svg")).toHaveCount(1);
      await expect(empty.locator("[data-slot=empty-content] [data-action]")).toHaveCount(1);
      await expect(at("emptyPlain").locator("[data-slot=empty-content]")).toHaveCount(0);

      // The error block
      const error = at("error");
      await expect(error.locator("[data-slot=empty-title]")).toHaveText("Couldn't load your trips");
      await expect(error.locator("[data-slot=empty-description]")).toHaveText(
        "Check your connection and try again. Nothing you entered is lost.",
      );
      await expect(error.locator("[data-slot=empty-icon] svg")).toHaveCount(1);
      await expect(error.locator("[data-slot=button][data-variant=outline]")).toHaveText(
        "Try again",
      );

      // The hero
      const hero = at("hero").locator("[data-whenture=hero]");
      await expect(hero).toHaveCSS("background-color", rgb(tokens.banner[scheme]));
      await expect(hero).toHaveCSS("color", rgb(tokens.bannerInk[scheme]));
      expect(await fill(hero)).not.toBe(plain);
      await expectSamePixel(
        async () => painted(page, tokens.banner[scheme], await css(hero, "border-top-color")),
        await painted(
          page,
          tokens.banner[scheme],
          scheme === "light" ? "transparent" : faded(tokens.bannerInk[scheme], 0.08),
        ),
        label("hero edge"),
      );

      // The kind tiles, each with its number
      for (const [kind, [tint, ink]] of Object.entries(KIND_COLOURS)) {
        const tile = at("tiles").locator(`[data-whenture=kind-tile][data-kind=${kind}]`);
        expect(await size(tile), label(kind)).toEqual([40, 40]);
        await expect(tile, label(kind)).toHaveCSS("background-color", rgb(tokens[tint][scheme]));
        await expect(tile, label(kind)).toHaveCSS("color", rgb(tokens[ink][scheme]));
        expect(await fill(tile), label(kind)).not.toBe(plain);
        await expect(tile.locator("svg"), label(kind)).toHaveCount(1);
        const number = tile.locator(".num");
        await expect(number, label(kind)).toHaveText("3");
        expect(await size(number), label(`${kind} number`)).toEqual([20, 20]);
      }

      // The chips
      const chips = at("chips").locator("[data-slot=badge]");
      await expect(chips).toHaveCount(CHIPS.length);
      for (const [index, [, , text, tint]] of CHIPS.entries()) {
        await expect(chips.nth(index), label(text)).toHaveText(text);
        await expect(chips.nth(index), label(text)).toHaveCSS(
          "background-color",
          rgb(tokens[tint][scheme]),
        );
      }

      // The list rows
      const rows = at("rows").locator("[data-whenture=list-row]");
      await expect(rows).toHaveCount(2);
      for (const [property, value] of [
        ["padding-top", "12px"],
        ["padding-bottom", "12px"],
        ["padding-left", "20px"],
        ["padding-right", "20px"],
      ] as const)
        await expect(rows.first(), property).toHaveCSS(property, value);
      const slots = rows.first().locator(":scope > *");
      await expect(slots).toHaveCount(3);
      await expect(slots.nth(0)).toHaveAttribute("data-lead", "");
      await expect(slots.nth(1)).toHaveText("One");
      await expect(slots.nth(1)).toHaveCSS("flex-grow", "1");
      await expect(slots.nth(2)).toHaveAttribute("data-trail", "");
      await expect(rows.first()).toHaveCSS("border-bottom-width", "1px");
      await expect(rows.first()).toHaveCSS("border-bottom-color", rgb(tokens.border[scheme]));
      await expect(rows.last()).toHaveCSS("border-bottom-width", "0px");

      // The skeleton rows, with and without tiles
      const skeleton = at("skeleton").locator("[data-whenture=skeleton-rows]");
      await expect(skeleton).toHaveAttribute("aria-hidden", "true");
      await expect(skeleton.locator(":scope > div")).toHaveCount(4);
      for (const row of await skeleton.locator(":scope > div").all()) {
        const tile = row.locator(":scope > :first-child");
        await expect(tile).toHaveAttribute("data-slot", "skeleton");
        expect(await size(tile)).toEqual([40, 40]);
      }
      const five = at("skeletonFive").locator("[data-whenture=skeleton-rows]");
      await expect(five).toHaveAttribute("aria-hidden", "true");
      await expect(five.locator(":scope > div")).toHaveCount(5);
      for (const [index, share] of FIRST_LINES.entries()) {
        const row = five.locator(":scope > div").nth(index);
        await expect(row.locator(":scope > :first-child")).not.toHaveAttribute(
          "data-slot",
          "skeleton",
        );
        const body = row.locator(":scope > .flex-1");
        const line = body.locator("[data-slot=skeleton]").first();
        const [lineWidth] = await size(line);
        const [bodyWidth] = await size(body);
        expect((lineWidth ?? 0) / (bodyWidth ?? 1), `first line of row ${index}`).toBeCloseTo(
          share,
          2,
        );
      }
    }
  });
});
