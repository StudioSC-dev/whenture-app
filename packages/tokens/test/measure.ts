import { contrastRatio, flatten } from "../src/contrast.ts";
import { tokens } from "../src/tokens.ts";
import type { Pair, Palette } from "./pairs.ts";

export function measure(pair: Pair, palette: Palette): number {
  const dark = palette === "dark";
  const foreground = (dark ? pair.dark?.foreground : undefined) ?? pair.foreground;
  const fg = tokens[foreground][palette];
  const bg =
    typeof pair.background === "string"
      ? tokens[(dark ? pair.dark?.background : undefined) ?? pair.background][palette]
      : flatten(
          pair.background[palette].color,
          pair.background[palette].alpha,
          tokens[pair.background.over][palette],
        );
  return Math.round(contrastRatio(fg, bg) * 100) / 100;
}
