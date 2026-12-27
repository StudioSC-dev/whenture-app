/**
 * Semantic colour tokens for the design canvases (docs/design/).
 *
 * This file is the source of truth. `pnpm --filter @whenture/tokens build` turns it into
 * dist/tokens.css. Each token names the canvas variable (`--t-<hex>`, named after the light value)
 * or literal it came from, and the canvas files that define it. The test suite re-reads the
 * canvases and fails when a value, a citation or a file list drifts.
 */

export interface TokenDefinition {
  /** The light palette value. */
  readonly light: string;
  /** The dark palette value (the canvas's dark set; equal to light when the canvas has none). */
  readonly dark: string;
  /** The canvas variable (`--t-<hex>`) this token maps, or a `#RRGGBB` literal used directly. */
  readonly from: string;
}

export const tokens = {
  // Text and ink (neutral)
  // --t-141413: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Primary text, icons, primary button fill, focus ring
  ink: { light: "#141413", dark: "#F3F1EA", from: "--t-141413" },
  // --t-44433e: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Body text and secondary controls
  inkSoft: { light: "#44433E", dark: "#D6D2C8", from: "--t-44433e" },
  // --t-55544f: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Captions and descriptions
  inkDim: { light: "#55544F", dark: "#C4C0B6", from: "--t-55544f" },
  // --t-6b6a66: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Labels and sub lines
  inkMuted: { light: "#6B6A66", dark: "#A9A59B", from: "--t-6b6a66" },
  // --t-8a887f: Main.dc.html. Faint labels and footers
  inkFaint: { light: "#8A887F", dark: "#9C988F", from: "--t-8a887f" },
  // --t-2c2c2a: Main.dc.html, Month.dc.html. Primary button hover fill
  inkHover: { light: "#2C2C2A", dark: "#D9D6CE", from: "--t-2c2c2a" },
  // Page and surfaces
  // --t-f6f4ee: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Page background
  page: { light: "#F6F4EE", dark: "#141413", from: "--t-f6f4ee" },
  // --t-ffffff: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Cards, inputs, chips, menus
  surface: { light: "#FFFFFF", dark: "#1E1E1C", from: "--t-ffffff" },
  // --t-f0ece2: Main.dc.html, Month.dc.html. Hover fill
  surfaceHover: { light: "#F0ECE2", dark: "#2E2D2A", from: "--t-f0ece2" },
  // --t-f1efe9: Month.dc.html. Month day with no price comparison
  surfaceMuted: { light: "#F1EFE9", dark: "#262624", from: "--t-f1efe9" },
  // --t-eae6dc: Main.dc.html, States.dc.html, FilterOptions.dc.html. Segmented control track, neutral pill
  surfaceSunken: { light: "#EAE6DC", dark: "#33322F", from: "--t-eae6dc" },
  // --t-e9e5da: States.dc.html. Neutral fill on the settings board
  surfaceSunkenAlt: { light: "#E9E5DA", dark: "#2E2D2A", from: "--t-e9e5da" },
  // --t-f3f0e8: FilterOptions.dc.html. Selected menu item
  surfaceSelected: { light: "#F3F0E8", dark: "#2A2926", from: "--t-f3f0e8" },
  // --t-1f1f1e: Main.dc.html. Next-trip banner
  banner: { light: "#1F1F1E", dark: "#2A2A28", from: "--t-1f1f1e" },
  // Lines and tracks
  // --t-e5e1d8: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Card and icon button borders
  border: { light: "#E5E1D8", dark: "#3A3936", from: "--t-e5e1d8" },
  // --t-d9d4c8: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Input, chip and ghost button borders
  borderStrong: { light: "#D9D4C8", dark: "#4A4844", from: "--t-d9d4c8" },
  // --t-b9b3a5: Main.dc.html. Dashed example chip border
  borderDashed: { light: "#B9B3A5", dark: "#6F6B63", from: "--t-b9b3a5" },
  // --t-c9c3b6: Main.dc.html, States.dc.html. Switch track when off
  trackOff: { light: "#C9C3B6", dark: "#57544E", from: "--t-c9c3b6" },
  // Good
  // --t-1f5b3f: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Good text on goodTint
  good: { light: "#1F5B3F", dark: "#9FD6B7", from: "--t-1f5b3f" },
  // --t-dcefe3: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Good pill fill
  goodTint: { light: "#DCEFE3", dark: "#1F3A2D", from: "--t-dcefe3" },
  // --t-e3f1e8: Month.dc.html, FilterOptions.dc.html. Good month day fill
  goodTintAlt: { light: "#E3F1E8", dark: "#1E3328", from: "--t-e3f1e8" },
  // --t-2f6f52: Main.dc.html, Month.dc.html, States.dc.html. Good heat cell, switch on
  goodSolid: { light: "#2F6F52", dark: "#4E9A76", from: "--t-2f6f52" },
  // --t-8cc5a2: Month.dc.html. Cheaper legend dot (no dark override: same in both palettes)
  goodDot: { light: "#8CC5A2", dark: "#8CC5A2", from: "--t-8cc5a2" },
  // Warn
  // --t-7a5200: Month.dc.html, FilterOptions.dc.html. Warn text on warnTint
  warn: { light: "#7A5200", dark: "#F0C878", from: "--t-7a5200" },
  // --t-8a5a00: Main.dc.html. Warn text on warnTintAlt (year score pill)
  warnAlt: { light: "#8A5A00", dark: "#F0C878", from: "--t-8a5a00" },
  // --t-fbf0d6: Month.dc.html, States.dc.html, FilterOptions.dc.html. Warn fill
  warnTint: { light: "#FBF0D6", dark: "#3A3020", from: "--t-fbf0d6" },
  // --t-fcefd1: Main.dc.html. Warn fill on the year view
  warnTintAlt: { light: "#FCEFD1", dark: "#3A3020", from: "--t-fcefd1" },
  // --t-e7b23d: Main.dc.html. Okay heat cell
  warnSolid: { light: "#E7B23D", dark: "#C9973A", from: "--t-e7b23d" },
  // --t-ebc870: Month.dc.html. Typical legend dot (no dark override: same in both palettes)
  warnDot: { light: "#EBC870", dark: "#EBC870", from: "--t-ebc870" },
  // Bad
  // --t-9b3b27: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Bad text on badTint
  bad: { light: "#9B3B27", dark: "#F0A08C", from: "--t-9b3b27" },
  // --t-fae2db: Month.dc.html, States.dc.html, FilterOptions.dc.html. Bad fill, alert fill
  badTint: { light: "#FAE2DB", dark: "#42261F", from: "--t-fae2db" },
  // --t-fbe1db: Main.dc.html. Bad fill on the year view
  badTintAlt: { light: "#FBE1DB", dark: "#42261F", from: "--t-fbe1db" },
  // --t-d9735c: Main.dc.html. Avoid heat cell
  badSolid: { light: "#D9735C", dark: "#C9664F", from: "--t-d9735c" },
  // --t-e59c88: Month.dc.html. Pricier legend dot (no dark override: same in both palettes)
  badDot: { light: "#E59C88", dark: "#E59C88", from: "--t-e59c88" },
  // Other roles
  // --t-b45309: Main.dc.html. Today month label
  today: { light: "#B45309", dark: "#F0A050", from: "--t-b45309" },
  // --t-8a4b12: Main.dc.html, States.dc.html. Repeat visit text on visitTint
  visit: { light: "#8A4B12", dark: "#F2B57E", from: "--t-8a4b12" },
  // --t-fce9d6: Main.dc.html, States.dc.html. Repeat visit fill
  visitTint: { light: "#FCE9D6", dark: "#3D2A1A", from: "--t-fce9d6" },
  // --t-1f4f6f: Main.dc.html. Info text on infoTint
  info: { light: "#1F4F6F", dark: "#A9D1EC", from: "--t-1f4f6f" },
  // --t-ddebf3: Main.dc.html. Info fill
  infoTint: { light: "#DDEBF3", dark: "#1D2E3A", from: "--t-ddebf3" },
  // --t-5a3e7a: Main.dc.html. Idea text on ideaTint
  idea: { light: "#5A3E7A", dark: "#CDB6EC", from: "--t-5a3e7a" },
  // --t-ece4f5: Main.dc.html. Idea fill
  ideaTint: { light: "#ECE4F5", dark: "#2E2538", from: "--t-ece4f5" },
  // Fixed colours the canvases write as literals (same in both palettes)
  // literal #FFFFFE: Main.dc.html. Banner text
  bannerInk: { light: "#FFFFFE", dark: "#FFFFFE", from: "#FFFFFE" },
  // literal #C9C3B6: Main.dc.html. Banner caption
  bannerInkMuted: { light: "#C9C3B6", dark: "#C9C3B6", from: "#C9C3B6" },
  // literal #E5E1D8: Main.dc.html. Banner detail line
  bannerInkSoft: { light: "#E5E1D8", dark: "#E5E1D8", from: "#E5E1D8" },
  // literal #FFFFFE: Main.dc.html, Month.dc.html, States.dc.html, FilterOptions.dc.html. Switch knob
  knob: { light: "#FFFFFE", dark: "#FFFFFE", from: "#FFFFFE" },
} as const satisfies Record<string, TokenDefinition>;

export type TokenName = keyof typeof tokens;

export const tokenNames = Object.keys(tokens) as TokenName[];
