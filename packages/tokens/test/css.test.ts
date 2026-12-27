import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateCss, toCssName } from "../src/css.ts";
import { tokenNames, tokens } from "../src/tokens.ts";
import { packageRoot } from "./canvas.ts";

type Scheme = "light" | "dark";

interface Rule {
  readonly selectors: string[];
  readonly media: boolean;
  readonly order: number;
  readonly declarations: Map<string, string>;
}

/** Reads the generated stylesheet's rules: top-level blocks, and blocks inside the one media query. */
function parseRules(css: string): Rule[] {
  const rules: Rule[] = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const push = (selectorText: string, body: string, media: boolean): void => {
    const declarations = new Map<string, string>();
    for (const match of body.matchAll(/([\w-]+):\s*([^;]+);/g)) {
      declarations.set(match[1] ?? "", (match[2] ?? "").trim());
    }
    rules.push({
      selectors: selectorText.split(",").map((selector) => selector.trim()),
      media,
      order: rules.length,
      declarations,
    });
  };
  const mediaBlock = /@media \(prefers-color-scheme: dark\) \{([\s\S]*?\n)\}\n/.exec(text);
  const outside = mediaBlock ? text.replace(mediaBlock[0], "") : text;
  for (const match of outside.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    push(match[1] ?? "", match[2] ?? "", false);
  }
  if (mediaBlock) {
    for (const match of (mediaBlock[1] ?? "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      push(match[1] ?? "", match[2] ?? "", true);
    }
  }
  return rules;
}

/**
 * Specificity of the simple selectors the stylesheet uses (`:root`, `.name`, `:not(.name)`), or
 * undefined when the selector does not match an element with these classes.
 */
function matches(selector: string, classes: readonly string[]): number | undefined {
  let specificity = 0;
  for (const part of selector.match(/:not\(\.[\w-]+\)|:root|\.[\w-]+/g) ?? []) {
    specificity += 1;
    if (part.startsWith(":not(")) {
      if (classes.includes(part.slice(6, -1))) return undefined;
    } else if (part.startsWith(".") && !classes.includes(part.slice(1))) {
      return undefined;
    }
  }
  return specificity;
}

/** The value a custom property resolves to on the root element: the cascade, by hand. */
function resolve(css: string, property: string, system: Scheme, classes: string[]): string {
  let best: { specificity: number; order: number; value: string } | undefined;
  for (const rule of parseRules(css)) {
    if (rule.media && system !== "dark") continue;
    const value = rule.declarations.get(property);
    if (value === undefined) continue;
    for (const selector of rule.selectors) {
      // a bare class selector is evaluated against the root's own classes (the root is :root)
      const specificity = matches(selector, classes);
      if (specificity === undefined) continue;
      if (!selector.includes(":root") && !/^\.[\w-]+$/.test(selector)) continue;
      if (
        !best ||
        specificity > best.specificity ||
        (specificity === best.specificity && rule.order > best.order)
      ) {
        best = { specificity, order: rule.order, value };
      }
    }
  }
  if (!best) throw new Error(`${property} does not resolve (${system}, .${classes.join(".")})`);
  return best.value;
}

const css = generateCss();

describe("tokens.css", () => {
  it("generated_css_defaults_to_light_follows_system_and_honours_explicit_overrides", () => {
    const names = tokenNames;
    const checks: ReadonlyArray<{
      scenario: string;
      system: Scheme;
      classes: string[];
      expected: Scheme;
    }> = [
      {
        scenario: "default is light with a light system",
        system: "light",
        classes: [],
        expected: "light",
      },
      { scenario: "no class follows a dark system", system: "dark", classes: [], expected: "dark" },
      {
        scenario: ".light wins over a dark system",
        system: "dark",
        classes: ["light"],
        expected: "light",
      },
      {
        scenario: ".dark wins over a light system",
        system: "light",
        classes: ["dark"],
        expected: "dark",
      },
      {
        scenario: ".dark agrees with a dark system",
        system: "dark",
        classes: ["dark"],
        expected: "dark",
      },
      {
        scenario: ".light agrees with a light system",
        system: "light",
        classes: ["light"],
        expected: "light",
      },
    ];

    for (const check of checks) {
      for (const name of names) {
        expect(
          resolve(css, toCssName(name), check.system, check.classes),
          `${check.scenario}: ${name}`,
        ).toBe(tokens[name][check.expected]);
      }
      expect(resolve(css, "color-scheme", check.system, check.classes), check.scenario).toBe(
        check.expected,
      );
    }

    // The three behaviours, read straight off the generated text.
    expect(css).toMatch(/^:root,\n\.light \{\n {2}color-scheme: light;/m);
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\) \{\n {2}:root:not\(\.light\) \{/);
    expect(css).toMatch(/^\.dark \{\n {2}color-scheme: dark;/m);
    // the explicit .dark block comes after the light default, so it wins at equal specificity
    expect(css.indexOf("\n.dark {")).toBeGreaterThan(css.indexOf(":root,\n.light {"));
  });

  it("every theme block declares the scales and aliases it should, with their exact right-hand sides", () => {
    const aliases = (palette: Scheme): [string, string][] => [
      ["--color-background", "var(--color-page)"],
      ["--color-foreground", "var(--color-ink)"],
      ["--color-card", "var(--color-surface)"],
      ["--color-card-foreground", "var(--color-ink)"],
      ["--color-popover", "var(--color-surface)"],
      ["--color-popover-foreground", "var(--color-ink)"],
      ["--color-primary", "var(--color-ink)"],
      ["--color-primary-foreground", `var(--color-${palette === "light" ? "surface" : "page"})`],
      ["--color-secondary", "var(--color-surface-sunken)"],
      ["--color-secondary-foreground", "var(--color-ink)"],
      ["--color-muted", "var(--color-surface-sunken)"],
      ["--color-muted-foreground", `var(--color-ink-${palette === "light" ? "dim" : "muted"})`],
      ["--color-accent", "var(--color-surface-hover)"],
      ["--color-accent-foreground", "var(--color-ink)"],
      ["--color-destructive", "var(--color-bad)"],
      ["--color-input", `var(--color-${palette === "light" ? "ink-faint" : "border-dashed"})`],
      ["--color-ring", "var(--color-ink-muted)"],
    ];
    const themed: Record<Scheme, [string, string][]> = {
      light: [
        ["--shadow-e1", "0 1px 2px #1F1F1E14, 0 1px 1px #1F1F1E0A"],
        ["--shadow-e3", "0 16px 44px #1F1F1E33, 0 2px 6px #1F1F1E14"],
        ["--shadow-glow", "0 0 20px -4px #FFFFFE8C"],
        ["--color-scrim", "#1F1F1E59"],
      ],
      dark: [
        ["--shadow-e1", "0 1px 2px #00000066"],
        ["--shadow-e3", "0 16px 44px #000000A6, 0 2px 6px #00000066"],
        ["--shadow-glow", "0 0 20px -4px #FFFFFE59"],
        ["--color-scrim", "#0000008C"],
      ],
    };
    const fixed: [string, string][] = [
      ["--radius", "12px"],
      ["--radius-pill", "9999px"],
      ["--spacing-ctl", "44px"],
      ["--font-sans", '"IBM Plex Sans", system-ui, sans-serif'],
      ["--font-heading", '"IBM Plex Sans", system-ui, sans-serif'],
      ["--text-hero", "2.75rem"],
      ["--text-hero--line-height", "1.09"],
      ["--font-weight-normal", "400"],
      ["--font-weight-medium", "500"],
      ["--font-weight-semibold", "600"],
      ["--numeric-figures", "tabular-nums"],
      ["--duration-fast", "150ms"],
      ["--duration-base", "220ms"],
      ["--duration-slow", "300ms"],
      ["--ease-standard", "cubic-bezier(0.4, 0, 0.2, 1)"],
      ["--ease-out-soft", "cubic-bezier(0.2, 0.75, 0.25, 1)"],
    ];
    const colours = (palette: Scheme): [string, string][] => [
      ["color-scheme", palette],
      ...tokenNames.map((name): [string, string] => [toCssName(name), tokens[name][palette]]),
    ];
    const block = (palette: Scheme) => [
      ...colours(palette),
      ...aliases(palette),
      ...themed[palette],
    ];

    expect(
      parseRules(css).map((rule) => ({
        selectors: rule.selectors,
        media: rule.media,
        declarations: [...rule.declarations],
      })),
    ).toEqual([
      {
        selectors: [":root", ".light"],
        media: false,
        declarations: [...block("light"), ...fixed],
      },
      // the parser lists the rules outside the media query first
      { selectors: [".dark"], media: false, declarations: block("dark") },
      { selectors: [":root:not(.light)"], media: true, declarations: block("dark") },
    ]);
  });

  it("names_tokens_as_tailwind_colour_variables", () => {
    expect(toCssName("inkMuted")).toBe("--color-ink-muted");
    expect(toCssName("ink")).toBe("--color-ink");
    expect(toCssName("goodTintAlt")).toBe("--color-good-tint-alt");
  });

  it("committed_dist_matches_generator_output", () => {
    expect(readFileSync(`${packageRoot}dist/tokens.css`, "utf8")).toBe(css);
  });
});
