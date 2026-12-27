import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const canvasNames = ["Main", "Month", "States", "FilterOptions"] as const;
export type CanvasName = (typeof canvasNames)[number];

export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const packageRoot = fileURLToPath(new URL("../", import.meta.url));

export function readRepoFile(path: string): string {
  return readFileSync(new URL(path, `file://${repoRoot}`), "utf8");
}

export function canvasFile(name: CanvasName): string {
  return `${name}.dc.html`;
}

export interface Canvas {
  readonly name: CanvasName;
  readonly text: string;
  /** `--t-<hex>` to the light value, from the `.app { ... }` block. */
  readonly light: ReadonlyMap<string, string>;
  /** `--t-<hex>` to the dark value, from the `.app.dark { ... }` block. */
  readonly dark: ReadonlyMap<string, string>;
  /** The dark set inside `@media (prefers-color-scheme: dark) { .app:not(.light) { ... } }`. */
  readonly mediaDark: ReadonlyMap<string, string>;
  /** Every `--t-<hex>` name that appears anywhere in the file. */
  readonly mentioned: ReadonlySet<string>;
}

function declarations(block: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of block.matchAll(/(--t-[0-9A-Fa-f]+):\s*(#[0-9A-Fa-f]{6})/g)) {
    map.set(match[1] ?? "", (match[2] ?? "").toUpperCase());
  }
  return map;
}

function blockAfter(text: string, pattern: RegExp, name: string): string {
  const match = pattern.exec(text);
  if (!match) throw new Error(`${name}: block not found (${pattern})`);
  return match[1] ?? "";
}

export function loadCanvas(name: CanvasName): Canvas {
  return parseCanvas(name, readRepoFile(`docs/design/${canvasFile(name)}`));
}

/** Reads the theme blocks of a canvas from its text. Variable names keep their exact spelling. */
export function parseCanvas(name: CanvasName, text: string): Canvas {
  return {
    name,
    text,
    light: declarations(blockAfter(text, /^\s*\.app \{([^}]*)\}/m, name)),
    dark: declarations(blockAfter(text, /^\s*\.app\.dark \{([^}]*)\}/m, name)),
    mediaDark: declarations(
      blockAfter(
        text,
        /@media \(prefers-color-scheme: dark\) \{\s*\.app:not\(\.light\) \{([^}]*)\}/,
        name,
      ),
    ),
    mentioned: new Set([...text.matchAll(/--t-[0-9A-Fa-f]+/g)].map((match) => match[0])),
  };
}

export function loadCanvases(): Canvas[] {
  return canvasNames.map(loadCanvas);
}

/** The dark value of a variable on a canvas: its dark override, or its light value when it has none. */
export function darkValue(canvas: Canvas, variable: string): string | undefined {
  return canvas.dark.get(variable) ?? canvas.light.get(variable);
}

/** A hex literal a canvas draws an icon shape with, as `stroke="#RRGGBB"` or `fill="#RRGGBB"`. */
export interface LiteralUse {
  readonly attr: "stroke" | "fill";
  readonly hex: string;
}

const shapeTag = /<(?:path|circle|rect|line|polyline|polygon|ellipse)\b((?:[^>"]|"[^"]*")*)>/g;

/** The literals drawn on shape elements in the canvas markup (after the style block). */
export function literalUses(canvas: Canvas): LiteralUse[] {
  const markup = canvas.text.split("</helmet>").slice(-1)[0] ?? "";
  const seen = new Map<string, LiteralUse>();
  for (const tag of markup.matchAll(shapeTag)) {
    for (const attr of ["stroke", "fill"] as const) {
      const value = new RegExp(`\\b${attr}="(#[0-9A-Fa-f]{6})"`).exec(tag[1] ?? "")?.[1];
      if (value) seen.set(`${attr}${value.toUpperCase()}`, { attr, hex: value.toUpperCase() });
    }
  }
  return [...seen.values()];
}

/** Splits the stylesheet into the dark `@media` block and everything else. */
function themeBlocks(text: string): { media: string; rest: string } {
  const start = text.indexOf("@media (prefers-color-scheme: dark) {");
  if (start < 0) return { media: "", rest: text };
  let depth = 0;
  let end = start;
  for (let i = text.indexOf("{", start); i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  return { media: text.slice(start, end), rest: text.slice(0, start) + text.slice(end) };
}

/**
 * Checks that the canvas swaps a drawn literal in dark: both the `.app.dark [attr="LIGHT"]` rule
 * and the media-query `.app:not(.light) [attr="LIGHT"]` rule must exist, name the same attribute
 * and light literal the icon uses, and set `attr: DARK`. Returns the problems found.
 */
export function darkOverrideProblems(canvas: Canvas, use: LiteralUse, dark: string): string[] {
  const { media, rest } = themeBlocks(canvas.text);
  const problems: string[] = [];
  const blocks: ReadonlyArray<readonly [string, string, string]> = [
    ["class block", rest, "\\.app\\.dark"],
    ["media block", media, "\\.app:not\\(\\.light\\)"],
  ];
  for (const [label, source, scope] of blocks) {
    const rules = [
      ...source.matchAll(
        new RegExp(`${scope}\\s+\\[${use.attr}="${use.hex}"\\]\\s*\\{([^}]*)\\}`, "gi"),
      ),
    ];
    const where = `${canvas.name} ${use.attr}="${use.hex}" ${label}`;
    if (rules.length === 0) {
      problems.push(`${where}: no dark rule targets this literal`);
      continue;
    }
    // every matching rule must set the dark value, so the one that wins (the last) is right too
    for (const rule of rules) {
      const set = new RegExp(`${use.attr}:\\s*(#[0-9A-Fa-f]{6})`).exec(rule[1] ?? "")?.[1];
      if (set?.toUpperCase() !== dark.toUpperCase()) {
        problems.push(`${where}: rule sets ${set ?? "nothing"}, expected ${dark}`);
      }
    }
  }
  return problems;
}
