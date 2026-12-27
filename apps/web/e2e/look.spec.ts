import { expect, type Locator, type Page, test } from "@playwright/test";
import { tokens } from "@whenture/tokens";
import { FIRST_VIEW_FONTS, fontName } from "../test/helpers/first-paint.ts";
import { MONTH_URL, signIn } from "./helpers.ts";
import { FEB } from "./month/fixtures.ts";
import { dateCell, json, lines, stubMonths } from "./month/support.ts";
import { yearBody } from "./year/fixtures.ts";
import { rgb, type Scheme } from "./year/support.ts";

/*
 * The look of the home build: fonts, scales, corners and motion, read from the browser.
 * e2e-cloud/look.spec.ts does the same for the cloud build and the library's colours. Probes are
 * elements added to the running app, so they meet the built stylesheet and nothing else.
 */

const SCHEMES = ["light", "dark"] as const;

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
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
}

function css(target: Locator, property: string, pseudo?: string): Promise<string> {
  return target.evaluate(
    (element, [name, part]) => getComputedStyle(element, part).getPropertyValue(name ?? ""),
    [property, pseudo] as const,
  );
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

  test("the first view requests exactly its listed font files", async ({ page }) => {
    // The first view of the home build: the year's scores in light, in a browser with no cache
    await page.route("**/v1/**", (route) => route.fulfill(json(yearBody)));
    const requested = trackFonts(page);
    await page.goto("/");
    await signIn(page, "any-bearer");
    await expect(page.getByTestId("year-grid")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.evaluate(() => document.fonts.ready);
    expect([...new Set(requested)].sort()).toEqual([...FIRST_VIEW_FONTS.home.year]);
  });

  test("the month view paints its digits and labels in IBM Plex Sans", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubMonths(page);
    await page.goto(MONTH_URL);
    await signIn(page, "any-bearer");
    const { bold, grey } = lines(page, FEB.bothTen);
    await expect(bold).toHaveText("₱45.9K 10n");
    await expect(grey).toHaveText("₱31.2K 10n");

    // Each real price keeps its own element and loses only what is not a digit or a point
    for (const [line, name] of [
      [bold, "bold"],
      [grey, "grey"],
    ] as const) {
      await line.evaluate((element, id) => {
        const [price, stay] = element.querySelectorAll("span");
        if (!price || !stay) throw new Error("a price line has a price and a stay");
        stay.id = `${id}-label`;
        price.id = `${id}-digits`;
        price.textContent = price.textContent.replace(/[^\d.]/g, "");
      }, name);
    }
    await page.evaluate(() => document.fonts.ready);
    const only = (postScriptName: string, glyphCount: number) => [{ postScriptName, glyphCount }];
    // The bold line asks for 700; 600 is the heaviest face there is
    const semibold = "IBMPlexSans-SemiBold";
    const medium = "IBMPlexSans-Medium";
    await expect.poll(() => platformFonts(page, "#bold-digits")).toEqual(only(semibold, 4));
    await expect.poll(() => platformFonts(page, "#bold-label")).toEqual(only(semibold, 3));
    await expect.poll(() => platformFonts(page, "#grey-digits")).toEqual(only(medium, 4));
    await expect.poll(() => platformFonts(page, "#grey-label")).toEqual(only(medium, 3));

    // The two controls: a family nobody declared, and the other weight's name
    expect(await platformFonts(page, "#grey-digits")).not.toEqual(only(semibold, 4));
    await page.locator("#grey-digits").evaluate((element) => {
      element.style.fontFamily = "'Never Declared'";
    });
    const undeclared = await platformFonts(page, "#grey-digits");
    expect(undeclared).toHaveLength(1);
    expect(undeclared[0]?.postScriptName).not.toMatch(/^IBMPlexSans/);
  });
});

test.describe("corners", () => {
  test("the month's arbitrary corners keep their computed radius", async ({ page }) => {
    await stubMonths(page);
    await page.goto(MONTH_URL);
    await signIn(page, "any-bearer");
    const cell = dateCell(page, FEB.bothTen);
    await expect(cell).toBeVisible();
    await expect(cell).toHaveClass(/rounded-\[10px\]/);
    await expect(cell).toHaveCSS("border-radius", "10px");
    const button = cell.locator("xpath=..");
    await expect(button).toHaveClass(/rounded-\[11px\]/);
    await expect(button).toHaveCSS("border-radius", "11px");
    const dot = page.getByTestId("legend-item").first().locator("xpath=preceding-sibling::*");
    await expect(dot).toHaveClass(/rounded-\[3px\]/);
    await expect(dot).toHaveCSS("border-radius", "3px");
    // The arrows that change the month
    const arrows = page.locator("[class*='size-10'][class*='rounded-[10px]']");
    await expect(arrows).toHaveCount(2);
    for (const arrow of await arrows.all()) await expect(arrow).toHaveCSS("border-radius", "10px");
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

test.describe("edges", () => {
  /** The system's scheme, with reduced motion so colours change at once; then two frames. */
  async function applyScheme(page: Page, scheme: Scheme): Promise<void> {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await expect(page.locator("body")).toHaveCSS("background-color", rgb(tokens.page[scheme]));
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
  }

  test("library edges with no colour of their own draw in the border colour in both themes", async ({
    page,
  }) => {
    await openSignedOut(page);
    const probes = await probe(page, `<div class="border-t">Edge</div>`);
    const edge = probes.locator(".border-t");
    for (const scheme of SCHEMES) {
      await applyScheme(page, scheme);
      const border = rgb(tokens.border[scheme]);
      expect(border).not.toBe(rgb(tokens.ink[scheme]));
      await expect(edge, scheme).toHaveCSS("border-top-width", "1px");
      await expect(edge, scheme).toHaveCSS("border-top-color", border);
      // The text colour beside it, which the edge took before
      await expect(edge, scheme).not.toHaveCSS("color", border);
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
    await stubMonths(page);
    await page.goto("/");
    await signIn(page, "any-bearer");
    await expect(page.getByTestId("year-grid")).toBeVisible();
    await expectEdgesUnchanged(page, "year", "main");

    await page.goto(MONTH_URL);
    await signIn(page, "any-bearer");
    await expect(dateCell(page, FEB.bothTen)).toBeVisible();
    await expectEdgesUnchanged(page, "month", "main");
  });
});
