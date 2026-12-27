import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { tokens } from "@whenture/tokens";
import { chooseTheme, MONTH_URL, openAccountMenu, signIn } from "./helpers.ts";
import { FEB } from "./month/fixtures.ts";
import { dateCell, stubMonths } from "./month/support.ts";

/*
 * AC14: the home shell's accessibility. axe on each region of the shell and of the You page, in
 * both themes at both widths; then target sizes, the tab order and the focus rings. The API is
 * stubbed, so no worker shares state.
 */

test.use({ viewport: { width: 1280, height: 800 } });

const SCHEMES = ["light", "dark"] as const;
type Scheme = (typeof SCHEMES)[number];
const PICK_NAMES = { light: "Light", dark: "Dark" } as const;
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const ACCOUNT = "Account and settings";

/** A token's colour as the browser computes it. */
function rgb(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
}

/** Two animation frames, so focus, scrolling and layout have caught up. */
async function frames(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

/** Every running animation and transition on the page has finished. */
async function animationsDone(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))),
  );
}

/** Picks the theme in the account menu against the opposite system setting. */
async function pickTheme(page: Page, scheme: Scheme): Promise<void> {
  await page.emulateMedia({
    colorScheme: scheme === "light" ? "dark" : "light",
    reducedMotion: "reduce",
  });
  await chooseTheme(page, PICK_NAMES[scheme]);
  await expect(page.locator("html")).toHaveClass(scheme);
  await frames(page);
}

/** One axe scan of one region: it must show, pass at least one rule and break no serious one. */
async function scan(page: Page, selector: string, label: string): Promise<void> {
  await expect(page.locator(selector).first(), `${label}: shows`).toBeVisible();
  const results = await new AxeBuilder({ page }).withTags(TAGS).include(selector).analyze();
  expect(results.passes.length, `${label}: passes something`).toBeGreaterThan(0);
  const serious = results.violations
    .filter(({ impact }) => impact === "serious" || impact === "critical")
    .map(({ id, nodes }) => `${id}: ${nodes.map(({ target }) => target.join(" ")).join(", ")}`);
  expect(serious, label).toEqual([]);
}

/** The regions shown at a width: the bars, the trip sections and the screen's own main. */
function regions(width: number, { sections, main }: { sections: boolean; main: boolean }) {
  return [
    ...(width >= 768
      ? ['[data-shell="top-bar"]']
      : ['[data-shell="account-row"]', '[data-shell="tab-bar"]']),
    ...(sections ? ['nav[aria-label="Trip sections"]'] : []),
    ...(main ? ["main"] : []),
  ];
}

/** The focused element: its role or tag, its name, and where in the shell it sits. */
async function focused(page: Page) {
  return await page.evaluate(() => {
    const element = document.activeElement;
    if (!element || element === document.body) return null;
    const area = element.closest("[data-shell]")?.getAttribute("data-shell") ?? "outside";
    const inSections = element.closest('nav[aria-label="Trip sections"]') !== null;
    const name = (element.getAttribute("aria-label") ?? element.textContent ?? "").trim();
    const style = getComputedStyle(element);
    return {
      name,
      area: inSections ? "sections" : area,
      inMain: element.closest("main") !== null,
      outline: [style.outlineStyle, style.outlineWidth, style.outlineOffset, style.outlineColor],
    };
  });
}

/** Focus at the top of the page, before the first control. */
async function toTop(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.body.setAttribute("tabindex", "-1");
    document.body.focus({ preventScroll: true });
    document.body.removeAttribute("tabindex");
    window.scrollTo(0, 0);
  });
}

/** The shell's own controls focused by Tab from the top, in order, with what each paints. */
async function tabOrder(page: Page, presses: number) {
  await toTop(page);
  const order: NonNullable<Awaited<ReturnType<typeof focused>>>[] = [];
  for (let press = 0; press < presses; press++) {
    await page.keyboard.press("Tab");
    await frames(page);
    const now = await focused(page);
    if (now === null) break;
    order.push(now);
  }
  return order;
}

/** What the order shows of the shell: shell controls by name, and each run of screen controls once. */
function shape(order: Awaited<ReturnType<typeof tabOrder>>): string[] {
  const out: string[] = [];
  for (const step of order) {
    const label =
      step.inMain || (step.area === "page" && step.name !== ACCOUNT) ? "screen" : step.name;
    if (label === "screen" && out.at(-1) === "screen") continue;
    out.push(label);
  }
  return out;
}

/** Each control at least 44 by 44. */
async function expectTargets(controls: Locator[], label: string): Promise<void> {
  for (const control of controls) {
    await expect(control, label).toBeVisible();
    const box = await control.boundingBox();
    const name = await control.evaluate((element) =>
      (element.getAttribute("aria-label") ?? element.textContent ?? "").trim(),
    );
    expect(box?.width ?? 0, `${label}: ${name} width`).toBeGreaterThanOrEqual(44);
    expect(box?.height ?? 0, `${label}: ${name} height`).toBeGreaterThanOrEqual(44);
  }
}

/** The ring colour of the theme now applied. */
const ringColour = (page: Page) =>
  page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.color = "var(--color-ring)";
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  });

/** Opens the menu by keyboard and checks each item's inset ring as focus moves through it. */
async function expectMenuRings(page: Page, label: string): Promise<void> {
  await page.getByRole("button", { name: ACCOUNT, exact: true }).focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await animationsDone(page);
  await expect(menu.locator(":focus"), `${label}: focus moves into the menu`).toHaveCount(1);
  const ring = await ringColour(page);
  const seen = new Set<string>();
  for (let press = 0; press < 5; press++) {
    const item = await page.evaluate(() => {
      const element = document.activeElement;
      const scroller = element?.closest('[role="menu"]')?.getBoundingClientRect();
      const box = element?.getBoundingClientRect();
      return {
        role: element?.getAttribute("role") ?? "",
        name: element?.textContent?.trim() ?? "",
        shadow: element ? getComputedStyle(element).boxShadow : "",
        inside:
          !!scroller &&
          !!box &&
          box.left >= scroller.left &&
          box.right <= scroller.right &&
          box.top >= scroller.top &&
          box.bottom <= scroller.bottom,
      };
    });
    expect(item.role, `${label}: focus is on an item`).toMatch(/^menuitem/);
    expect(item.shadow, `${label}: ${item.name}'s ring`).toContain(`${ring} 0px 0px 0px 2px inset`);
    expect(item.inside, `${label}: ${item.name} inside the menu`).toBe(true);
    seen.add(item.name);
    await page.keyboard.press("ArrowDown");
    await frames(page);
  }
  expect(seen.size, `${label}: every item`).toBe(5);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
}

/** Opens `path` and signs in with a pasted bearer: a full load drops the last one. */
async function open(page: Page, path: string, ready: Locator): Promise<void> {
  await page.goto(path);
  await signIn(page, "any-bearer");
  await expect(ready).toBeVisible();
  await page.waitForLoadState("networkidle");
}

test.describe("the shell's accessibility", () => {
  test("the shell has no serious or critical axe violation at 1280 and 390 in both themes", async ({
    page,
  }) => {
    // Dozens of scans, in two themes at two widths: past the default 30 seconds under load
    test.setTimeout(120_000);
    await stubMonths(page);
    const pages = [
      { path: "/", ready: page.getByTestId("year-grid"), main: false },
      { path: MONTH_URL, ready: dateCell(page, FEB.bothTen), main: false },
      { path: "/you", ready: page.getByRole("heading", { level: 1, name: "You" }), main: true },
    ];
    await open(page, "/", page.getByTestId("year-grid"));
    for (const scheme of SCHEMES) {
      await open(page, "/", page.getByTestId("year-grid"));
      await pickTheme(page, scheme);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 800 });
        for (const { path, ready, main } of pages) {
          await open(page, path, ready);
          await expect(page.locator("html")).toHaveClass(scheme);
          for (const region of regions(width, { sections: false, main })) {
            await scan(page, region, `${scheme} ${width} ${path} ${region}`);
          }
        }
        // The open menu, on the year
        await open(page, "/", page.getByTestId("year-grid"));
        await openAccountMenu(page);
        await animationsDone(page);
        await scan(page, '[role="menu"]', `${scheme} ${width} the menu`);
        await page.keyboard.press("Escape");
        await expect(page.getByRole("menu")).toHaveCount(0);
      }
    }
  });

  test("every shell control is at least 44 by 44, with a visible focus outline in tab order", async ({
    page,
  }) => {
    await stubMonths(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, "/", page.getByTestId("year-grid"));
    const ring = await ringColour(page);
    const bannerInk = rgb(tokens.bannerInk.light);
    expect(ring).not.toBe(bannerInk);
    const expected = {
      1280: ["When", "You", ACCOUNT, "screen"],
      390: [ACCOUNT, "screen", "When", "You"],
    } as const;
    for (const width of [1280, 390] as const) {
      await page.setViewportSize({ width, height: 800 });
      await frames(page);
      const label = `${width}`;
      const places = page.getByRole("navigation", { name: "Places" });
      await expectTargets(
        [
          ...["When", "You"].map((name) => places.getByRole("link", { name, exact: true })),
          page.getByRole("button", { name: ACCOUNT, exact: true }),
        ],
        label,
      );
      await openAccountMenu(page);
      await expectTargets(
        [
          ...["Light", "Dark", "Match system"].map((name) =>
            page.getByRole("menuitemradio", { name, exact: true }),
          ),
          ...["Settings", "Sign out"].map((name) =>
            page.getByRole("menuitem", { name, exact: true }),
          ),
        ],
        `${label}, the menu`,
      );
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);

      // The tab order, and each shell control's outline as Tab reaches it
      const order = await tabOrder(page, 400);
      expect(shape(order), `${label}: tab order`).toEqual(expected[width]);
      for (const step of order) {
        if (step.area === "page" || step.inMain) continue;
        expect(step.outline, `${label}: ${step.name} in ${step.area}`).toEqual([
          "solid",
          "2px",
          "2px",
          step.area === "top-bar" ? bannerInk : ring,
        ]);
      }
      await expectMenuRings(page, label);
    }
  });
});
