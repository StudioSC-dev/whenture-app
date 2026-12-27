/**
 * Everything beyond colour: corners, control height, type, elevation and motion.
 *
 * The values are structured (numbers, layers, control points), not CSS text, so another generator
 * can read them. `css.ts` writes the fixed scales once and the themed scales in every theme block.
 */

export type ScaleValue =
  | { readonly kind: "px"; readonly px: number }
  | { readonly kind: "rem"; readonly rem: number }
  | { readonly kind: "ms"; readonly ms: number }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "keyword"; readonly keyword: string }
  | { readonly kind: "families"; readonly families: readonly string[] }
  | {
      readonly kind: "bezier";
      readonly points: readonly [x1: number, y1: number, x2: number, y2: number];
    };

/** A colour with its opacity as a byte, 0 to 255. */
export interface TranslucentColor {
  /** `#RRGGBB`. */
  readonly color: string;
  readonly alpha: number;
}

/** One layer of a shadow, in pixels. */
export interface ShadowLayer extends TranslucentColor {
  readonly x: number;
  readonly y: number;
  readonly blur: number;
  readonly spread: number;
}

export type ThemedValue =
  | { readonly kind: "shadow"; readonly layers: readonly ShadowLayer[] }
  | ({ readonly kind: "color" } & TranslucentColor);

export interface FixedScale {
  /** The CSS custom property the scale is written as. */
  readonly css: `--${string}`;
  readonly value: ScaleValue;
}

export interface ThemedScale {
  /** The CSS custom property the scale is written as. */
  readonly css: `--${string}`;
  readonly light: ThemedValue;
  readonly dark: ThemedValue;
}

const px = (value: number): ScaleValue => ({ kind: "px", px: value });
const rem = (value: number): ScaleValue => ({ kind: "rem", rem: value });
const ms = (value: number): ScaleValue => ({ kind: "ms", ms: value });
const number = (value: number): ScaleValue => ({ kind: "number", value });

const plex: ScaleValue = {
  kind: "families",
  families: ["IBM Plex Sans", "system-ui", "sans-serif"],
};

/** The same in light and dark. */
export const fixedScales = {
  // Corners. The web keeps Tailwind's rounded-full for pills; the pill value is for other generators
  radius: { css: "--radius", value: px(12) },
  radiusPill: { css: "--radius-pill", value: px(9999) },
  // Fields and buttons
  controlHeight: { css: "--spacing-ctl", value: px(44) },
  // Type
  fontSans: { css: "--font-sans", value: plex },
  fontHeading: { css: "--font-heading", value: plex },
  textHero: { css: "--text-hero", value: rem(2.75) },
  textHeroLineHeight: { css: "--text-hero--line-height", value: number(1.09) },
  weightNormal: { css: "--font-weight-normal", value: number(400) },
  weightMedium: { css: "--font-weight-medium", value: number(500) },
  weightSemibold: { css: "--font-weight-semibold", value: number(600) },
  // Prices, dates and times
  numeric: { css: "--numeric-figures", value: { kind: "keyword", keyword: "tabular-nums" } },
  // Motion
  durationFast: { css: "--duration-fast", value: ms(150) },
  durationBase: { css: "--duration-base", value: ms(220) },
  durationSlow: { css: "--duration-slow", value: ms(300) },
  easeStandard: { css: "--ease-standard", value: { kind: "bezier", points: [0.4, 0, 0.2, 1] } },
  easeOutSoft: { css: "--ease-out-soft", value: { kind: "bezier", points: [0.2, 0.75, 0.25, 1] } },
} as const satisfies Record<string, FixedScale>;

const layer = (
  x: number,
  y: number,
  blur: number,
  spread: number,
  color: string,
  alpha: number,
): ShadowLayer => ({ x, y, blur, spread, color, alpha });
const shadow = (...layers: ShadowLayer[]): ThemedValue => ({ kind: "shadow", layers });

/** Different in light and dark. */
export const themedScales = {
  // Resting cards
  e1: {
    css: "--shadow-e1",
    light: shadow(layer(0, 1, 2, 0, "#1F1F1E", 0x14), layer(0, 1, 1, 0, "#1F1F1E", 0x0a)),
    dark: shadow(layer(0, 1, 2, 0, "#000000", 0x66)),
  },
  // Sheets, dialogs and menus
  e3: {
    css: "--shadow-e3",
    light: shadow(layer(0, 16, 44, 0, "#1F1F1E", 0x33), layer(0, 2, 6, 0, "#1F1F1E", 0x14)),
    dark: shadow(layer(0, 16, 44, 0, "#000000", 0xa6), layer(0, 2, 6, 0, "#000000", 0x66)),
  },
  glow: {
    css: "--shadow-glow",
    light: shadow(layer(0, 0, 20, -4, "#FFFFFE", 0x8c)),
    dark: shadow(layer(0, 0, 20, -4, "#FFFFFE", 0x59)),
  },
  // Dims the page behind a sheet or a dialog
  scrim: {
    css: "--color-scrim",
    light: { kind: "color", color: "#1F1F1E", alpha: 0x59 },
    dark: { kind: "color", color: "#000000", alpha: 0x8c },
  },
} as const satisfies Record<string, ThemedScale>;

export interface TypeStep {
  readonly sizeRem: number;
  readonly lineHeightRem: number;
}

/**
 * The type steps, which are Tailwind 4's own. They are recorded for other generators and not
 * written to the stylesheet, so the web always uses Tailwind's.
 */
export const typeSteps = {
  xs: { sizeRem: 0.75, lineHeightRem: 1 },
  sm: { sizeRem: 0.875, lineHeightRem: 1.25 },
  base: { sizeRem: 1, lineHeightRem: 1.5 },
  lg: { sizeRem: 1.125, lineHeightRem: 1.75 },
  xl: { sizeRem: 1.25, lineHeightRem: 1.75 },
  "2xl": { sizeRem: 1.5, lineHeightRem: 2 },
  "3xl": { sizeRem: 1.875, lineHeightRem: 2.25 },
  "4xl": { sizeRem: 2.25, lineHeightRem: 2.5 },
} as const satisfies Record<string, TypeStep>;

const length = (value: number): string => (value === 0 ? "0" : `${value}px`);

const translucent = ({ color, alpha }: TranslucentColor): string =>
  `${color}${alpha.toString(16).padStart(2, "0")}`.toUpperCase();

/** A fixed scale's value as CSS. */
export function scaleCss(value: ScaleValue): string {
  switch (value.kind) {
    case "px":
      return length(value.px);
    case "rem":
      return `${value.rem}rem`;
    case "ms":
      return `${value.ms}ms`;
    case "number":
      return String(value.value);
    case "keyword":
      return value.keyword;
    case "families":
      return value.families.map((name) => (name.includes(" ") ? `"${name}"` : name)).join(", ");
    case "bezier":
      return `cubic-bezier(${value.points.join(", ")})`;
  }
}

/** A themed scale's value as CSS. */
export function themedCss(value: ThemedValue): string {
  if (value.kind === "color") return translucent(value);
  return value.layers
    .map((part) =>
      [
        length(part.x),
        length(part.y),
        length(part.blur),
        ...(part.spread === 0 ? [] : [length(part.spread)]),
        translucent(part),
      ].join(" "),
    )
    .join(", ");
}

/** A type step as Tailwind writes it. */
export function typeStepCss(step: TypeStep): { size: string; lineHeight: string } {
  return {
    size: `${step.sizeRem}rem`,
    lineHeight: `calc(${step.lineHeightRem} / ${step.sizeRem})`,
  };
}
