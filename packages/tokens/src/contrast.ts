export interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** Parses `#RRGGBB` (any case). */
export function parseHex(hex: string): Rgb {
  const match = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
  if (!match) throw new Error(`not a #RRGGBB colour: ${hex}`);
  return {
    r: Number.parseInt(match[1] ?? "", 16),
    g: Number.parseInt(match[2] ?? "", 16),
    b: Number.parseInt(match[3] ?? "", 16),
  };
}

/** WCAG 2.2 relative luminance. */
export function luminance(hex: string): number {
  const { r, g, b } = parseHex(hex);
  const channel = (value: number): number => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG 2.2 contrast ratio, 1 to 21. */
export function contrastRatio(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** The colour that results from painting `overlay` at `alpha` over an opaque `base`, as `#RRGGBB`. */
export function flatten(overlay: string, alpha: number, base: string): string {
  const top = parseHex(overlay);
  const under = parseHex(base);
  const mix = (t: number, u: number): string =>
    Math.round(t * alpha + u * (1 - alpha))
      .toString(16)
      .padStart(2, "0");
  return `#${mix(top.r, under.r)}${mix(top.g, under.g)}${mix(top.b, under.b)}`.toUpperCase();
}
