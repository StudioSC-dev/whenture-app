import { describe, expect, it } from "vitest";
import {
  type AliasDefinition,
  type AliasName,
  aliases,
  aliasNames,
  isIdentityAlias,
  toAliasCssName,
} from "../src/aliases.ts";
import { contrastRatio } from "../src/contrast.ts";
import { generateCss, toCssName } from "../src/css.ts";
import { type TokenName, tokenNames, tokens } from "../src/tokens.ts";
import { thresholds } from "./pairs.ts";

type Theme = "light" | "dark";
const THEMES: readonly Theme[] = ["light", "dark"];

/** The approved mapping, written out here and not read from the source. */
const APPROVED: Readonly<Record<string, readonly [light: string, dark: string]>> = {
  background: ["page", "page"],
  foreground: ["ink", "ink"],
  card: ["surface", "surface"],
  "card-foreground": ["ink", "ink"],
  popover: ["surface", "surface"],
  "popover-foreground": ["ink", "ink"],
  primary: ["ink", "ink"],
  "primary-foreground": ["surface", "page"],
  secondary: ["surfaceSunken", "surfaceSunken"],
  "secondary-foreground": ["ink", "ink"],
  muted: ["surfaceSunken", "surfaceSunken"],
  "muted-foreground": ["inkDim", "inkMuted"],
  accent: ["surfaceHover", "surfaceHover"],
  "accent-foreground": ["ink", "ink"],
  destructive: ["bad", "bad"],
  border: ["border", "border"],
  input: ["inkFaint", "borderDashed"],
  ring: ["inkMuted", "inkMuted"],
};

const css = generateCss();

/** The declarations of the three theme blocks, in file order: light, the dark system, `.dark`. */
function themeBlocks(): { theme: Theme; declarations: Map<string, string> }[] {
  const bodies = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/\{([^{}]*)\}/g)];
  return bodies.map((body) => {
    const declarations = new Map(
      [...(body[1] ?? "").matchAll(/([\w-]+):\s*([^;]+);/g)].map((m) => [m[1] ?? "", m[2] ?? ""]),
    );
    return { theme: declarations.get("color-scheme") as Theme, declarations };
  });
}

const targetOf = (name: AliasName, theme: Theme): TokenName => aliases[name][theme];

/** The aliases whose target is not a token. */
function unresolved(map: Record<string, { light: string; dark: string }>): string[] {
  const known = new Set<string>(tokenNames);
  return Object.entries(map)
    .filter(([, target]) => !known.has(target.light) || !known.has(target.dark))
    .map(([name]) => name);
}

type Pair = readonly [foreground: AliasName, background: AliasName, bar: number];
const PAIRS: readonly Pair[] = [
  ["foreground", "background", thresholds.text],
  ["card-foreground", "card", thresholds.text],
  ["muted-foreground", "muted", thresholds.text],
  ["muted-foreground", "card", thresholds.text],
  ["primary-foreground", "primary", thresholds.text],
  ["destructive", "background", thresholds.text],
  ["destructive", "card", thresholds.text],
  ["input", "card", thresholds.mark],
  ["input", "background", thresholds.mark],
  ["ring", "card", thresholds.mark],
  ["ring", "background", thresholds.mark],
];

type AliasMap = Readonly<Record<AliasName, AliasDefinition>>;

function ratio(map: AliasMap, foreground: AliasName, background: AliasName, theme: Theme): number {
  return contrastRatio(
    tokens[map[foreground][theme]][theme],
    tokens[map[background][theme]][theme],
  );
}

/** Every pair under its bar, as `foreground on background, theme`. */
function failures(map: AliasMap): string[] {
  return PAIRS.flatMap(([foreground, background, bar]) =>
    THEMES.filter((theme) => ratio(map, foreground, background, theme) < bar).map(
      (theme) => `${foreground} on ${background}, ${theme}`,
    ),
  );
}

describe("library aliases", () => {
  it("the alias map is exactly the approved mapping", () => {
    expect(
      Object.fromEntries(
        aliasNames.map((name) => [name, [targetOf(name, "light"), targetOf(name, "dark")]]),
      ),
    ).toEqual(APPROVED);
  });

  it("every alias resolves to a token in both themes", () => {
    expect(unresolved(aliases)).toEqual([]);
    // an alias to a token that does not exist is found
    expect(unresolved({ ...aliases, ring: { light: "inkMuted", dark: "inkMissing" } })).toEqual([
      "ring",
    ]);
  });

  it("identity aliases add no variable", () => {
    expect(aliasNames.filter(isIdentityAlias)).toEqual(["border"]);
    const blocks = themeBlocks();
    expect(blocks.map((block) => block.theme)).toEqual(["light", "dark", "dark"]);
    for (const { theme, declarations } of blocks) {
      // still the token's own value, declared once in the block
      expect(declarations.get("--color-border")).toBe(tokens.border[theme]);
    }
    expect(css.match(/--color-border:/g)).toHaveLength(blocks.length);
    expect(css).not.toContain("var(--color-border)");
  });

  it("each theme block declares every alias with its exact target", () => {
    for (const { theme, declarations } of themeBlocks()) {
      for (const [name, [light, dark]] of Object.entries(APPROVED)) {
        if (name === "border") continue;
        const target = (theme === "light" ? light : dark) as TokenName;
        expect(declarations.get(`--color-${name}`), `${theme}: ${name}`).toBe(
          `var(${toCssName(target)})`,
        );
      }
    }
    expect(toAliasCssName("muted-foreground")).toBe("--color-muted-foreground");
  });

  it("resolved alias pairs meet their contrast in both themes", () => {
    expect(failures(aliases)).toEqual([]);
    // the edge of a field
    const edge = (background: AliasName, theme: Theme) =>
      Number(ratio(aliases, "input", background, theme).toFixed(2));
    expect(edge("card", "light")).toBe(3.55);
    expect(edge("background", "light")).toBe(3.23);
    expect(edge("card", "dark")).toBe(3.15);
    expect(edge("background", "dark")).toBe(3.48);

    // the drawn values that were not kept fail
    const drawnMuted: AliasMap = {
      ...aliases,
      "muted-foreground": { light: "inkMuted", dark: "inkMuted" },
    };
    expect(ratio(drawnMuted, "muted-foreground", "muted", "light")).toBeCloseTo(4.34, 2);
    expect(failures(drawnMuted)).toEqual(["muted-foreground on muted, light"]);
    const drawnInput: AliasMap = {
      ...aliases,
      input: { light: "borderStrong", dark: "borderStrong" },
    };
    expect(ratio(drawnInput, "input", "card", "light")).toBeCloseTo(1.48, 2);
    expect(ratio(drawnInput, "input", "card", "dark")).toBeCloseTo(1.83, 2);
    expect(failures(drawnInput)).toEqual([
      "input on card, light",
      "input on card, dark",
      "input on background, light",
      "input on background, dark",
    ]);
  });
});
