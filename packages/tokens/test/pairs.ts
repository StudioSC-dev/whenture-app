import type { TokenName } from "../src/tokens.ts";
import type { CanvasName } from "./canvas.ts";

export type Palette = "light" | "dark";

/**
 * What a pair is, the same union the derivation emits: `text` is an element with its own text,
 * `mark` is a dot, cell, switch, knob or icon shape.
 */
export type PairRole = "text" | "mark";

/** WCAG 2.2 AA, by role: 4.5:1 for normal text, 3:1 for UI marks. The only place a bar is set. */
export const thresholds: Record<PairRole, number> = { text: 4.5, mark: 3 };

/** A translucent layer painted over a token, as the canvases do for `.dayTag`. */
export interface Overlay {
  readonly over: TokenName;
  readonly light: { readonly color: string; readonly alpha: number };
  readonly dark: { readonly color: string; readonly alpha: number };
}

export interface Pair {
  readonly canvas: CanvasName;
  readonly usage: string;
  readonly foreground: TokenName;
  readonly background: TokenName | Overlay;
  readonly role: PairRole;
  /** Where the canvas swaps one side of the pair in the dark palette (a hard-coded dark override). */
  readonly dark?: { readonly foreground?: TokenName; readonly background?: TokenName };
  /**
   * Set only on pairs the derivation cannot see by design (hover, focus, dark-only swaps, usages
   * under its documented limits). The test requires this field on exactly the pairs no derived
   * usage matches, and rejects it on any pair a derived usage does match.
   */
  readonly handInventoried?: string;
}

const text = (
  canvas: CanvasName,
  usage: string,
  foreground: TokenName,
  background: TokenName | Overlay,
): Pair => ({ canvas, usage, foreground, background, role: "text" });

const mark = (
  canvas: CanvasName,
  usage: string,
  foreground: TokenName,
  background: TokenName | Overlay,
): Pair => ({ canvas, usage, foreground, background, role: "mark" });

/** `.dayTag` in Month: rgba(255,255,255,0.75) in light, rgba(20,20,19,0.55) in dark, over the day fill. */
const dayTagOver = (over: TokenName): Overlay => ({
  over,
  light: { color: "#FFFFFF", alpha: 0.75 },
  dark: { color: "#141413", alpha: 0.55 },
});

export const pairs: readonly Pair[] = [
  // Main: the year view
  text("Main", "heading and brand on page", "ink", "page"),
  text("Main", "section copy on page", "inkSoft", "page"),
  text("Main", "subtitle on page", "inkMuted", "page"),
  text("Main", "footer and today line on page", "inkFaint", "page"),
  text("Main", "assistant answer card on page", "inkDim", "page"),
  text("Main", "buttons and chips on surface", "ink", "surface"),
  text("Main", "example chip and tab labels on surface", "inkSoft", "surface"),
  text("Main", "trip dates on surface", "inkDim", "surface"),
  text("Main", "prompt label and trip notes on surface", "inkMuted", "surface"),
  text("Main", "month labels and destination subtitles on surface", "inkFaint", "surface"),
  text("Main", "today month label on surface", "today", "surface"),
  text("Main", "primary button label", "surface", "ink"),
  {
    ...text("Main", "primary button label on hover", "surface", "inkHover"),
    handInventoried: "hover state: the derivation skips pseudo-class rules",
  },
  {
    ...text("Main", "banner button label on hover", "ink", "surfaceHover"),
    handInventoried: "hover state: the derivation skips pseudo-class rules",
  },
  text("Main", "active tab label", "surface", "ink"),
  text("Main", "score pill good", "good", "goodTint"),
  {
    ...text("Main", "score pill okay", "warnAlt", "warnTintAlt"),
    handInventoried:
      "the stylesheet defines this pill but no element in this canvas uses the class, so the derivation sees no usage",
  },
  {
    ...text("Main", "score pill avoid", "bad", "badTintAlt"),
    handInventoried:
      "the stylesheet defines this pill but no element in this canvas uses the class, so the derivation sees no usage",
  },
  text("Main", "new-to-you pill", "info", "infoTint"),
  text("Main", "trip pill booked", "good", "goodTint"),
  text("Main", "trip pill planning", "inkSoft", "surfaceSunken"),
  text("Main", "trip pill idea", "idea", "ideaTint"),
  text("Main", "repeat visit pill", "visit", "visitTint"),
  text("Main", "banner text", "bannerInk", "banner"),
  text("Main", "banner caption", "bannerInkMuted", "banner"),
  text("Main", "banner detail", "bannerInkSoft", "banner"),
  mark("Main", "heat cell good on surface", "goodSolid", "surface"),
  mark("Main", "heat cell okay on surface", "warnSolid", "surface"),
  mark("Main", "heat cell avoid on surface", "badSolid", "surface"),
  mark("Main", "legend dot good on page", "goodSolid", "page"),
  mark("Main", "legend dot okay on page", "warnSolid", "page"),
  mark("Main", "legend dot avoid on page", "badSolid", "page"),
  mark("Main", "switch on, track on page", "goodSolid", "page"),
  mark("Main", "switch off, track on page", "trackOff", "page"),
  mark("Main", "switch on, track on surface", "goodSolid", "surface"),
  mark("Main", "switch on, knob on track", "knob", "goodSolid"),
  mark("Main", "switch off, knob on track", "knob", "trackOff"),
  mark("Main", "focus ring on surface", "ink", "surface"),
  mark("Main", "brand icon on page", "ink", "page"),

  // Month: the price calendar
  text("Month", "heading and brand on page", "ink", "page"),
  text("Month", "year view link on page", "inkSoft", "page"),
  text("Month", "tab label on page", "inkDim", "page"),
  text("Month", "tab sub line on page", "inkMuted", "page"),
  text("Month", "phase bar text on page", "ink", "page"),
  text("Month", "premium and compare lines on page", "inkSoft", "page"),
  text("Month", "chips on surface", "ink", "surface"),
  text("Month", "active chip", "surface", "ink"),
  text("Month", "notes and legend on surface", "inkSoft", "surface"),
  text("Month", "stat lines on surface", "inkDim", "surface"),
  text("Month", "weekday labels and sub lines on surface", "inkMuted", "surface"),
  text("Month", "score pill good", "good", "goodTint"),
  text("Month", "day number and cheapest line, good day", "inkSoft", "goodTintAlt"),
  text("Month", "day price, good day", "good", "goodTintAlt"),
  text("Month", "day number and cheapest line, okay day", "inkSoft", "warnTint"),
  text("Month", "day price, okay day", "warn", "warnTint"),
  text("Month", "day number and cheapest line, avoid day", "inkSoft", "badTint"),
  text("Month", "day price, avoid day", "bad", "badTint"),
  text("Month", "day number, muted day", "inkMuted", "surfaceMuted"),
  text("Month", "day tag on good day", "inkSoft", dayTagOver("goodTintAlt")),
  text("Month", "day tag on okay day", "inkSoft", dayTagOver("warnTint")),
  text("Month", "day tag on avoid day", "inkSoft", dayTagOver("badTint")),
  text("Month", "day tag on muted day", "inkSoft", dayTagOver("surfaceMuted")),
  {
    canvas: "Month",
    usage: "range end tag (dark palette swaps to the page colour on the ink fill)",
    foreground: "surface",
    background: "ink",
    role: "text",
    dark: { foreground: "page" },
  },
  text("Month", "primary button label", "surface", "ink"),
  {
    ...text("Month", "primary button label on hover", "surface", "inkHover"),
    handInventoried: "hover state: the derivation skips pseudo-class rules",
  },
  mark("Month", "legend dot cheaper on surface", "goodDot", "surface"),
  mark("Month", "legend dot typical on surface", "warnDot", "surface"),
  mark("Month", "legend dot pricier on surface", "badDot", "surface"),
  mark("Month", "brand icon on page", "ink", "page"),
  mark("Month", "year view arrow on page", "inkSoft", "page"),
  mark("Month", "chip icon on surface", "ink", "surface"),
  mark("Month", "active chip icon", "surface", "ink"),
  {
    ...mark("Month", "focus ring on good day", "ink", "goodTintAlt"),
    handInventoried: "focus-visible state: the derivation skips pseudo-class rules",
  },

  // States: settings and alerts
  text("States", "heading and brand on page", "ink", "page"),
  text("States", "back link on page", "inkSoft", "page"),
  text("States", "subtitle on page", "inkMuted", "page"),
  text("States", "card copy on surface", "ink", "surface"),
  text("States", "captions on surface", "inkDim", "surface"),
  text("States", "labels and sub lines on surface", "inkMuted", "surface"),
  text("States", "primary button label", "surface", "ink"),
  text("States", "pill cheaper", "good", "goodTint"),
  text("States", "pill costlier", "bad", "badTint"),
  text("States", "pill muted", "inkSoft", "surfaceSunken"),
  text("States", "repeat visit pill", "visit", "visitTint"),
  text("States", "alert title on bad fill", "ink", "badTint"),
  text("States", "alert body on bad fill", "inkSoft", "badTint"),
  text("States", "alert title on warn fill", "ink", "warnTint"),
  text("States", "alert body on warn fill", "inkSoft", "warnTint"),
  mark("States", "alert icon on bad fill", "bad", "badTint"),
  mark("States", "alert icon on warn fill", "warn", "warnTint"),
  mark("States", "empty-state icon on sunken fill", "inkFaint", "surfaceSunkenAlt"),
  mark("States", "switch on, track on surface", "goodSolid", "surface"),
  mark("States", "brand icon on page", "ink", "page"),
  mark("States", "back arrow on page", "inkSoft", "page"),
  mark("States", "theme button icon on surface", "ink", "surface"),
  mark("States", "switch on, knob on track", "knob", "goodSolid"),
  mark("States", "switch off, track on surface", "trackOff", "surface"),
  mark("States", "switch off, knob on track", "knob", "trackOff"),

  // FilterOptions: month view filter options
  text("FilterOptions", "note on page", "ink", "page"),
  text("FilterOptions", "caption on page", "inkMuted", "page"),
  text("FilterOptions", "option title on surface", "ink", "surface"),
  text("FilterOptions", "option caption on surface", "inkDim", "surface"),
  text("FilterOptions", "option label on surface", "inkMuted", "surface"),
  text("FilterOptions", "segment button on track", "inkSoft", "surfaceSunken"),
  text("FilterOptions", "active segment on surface", "ink", "surface"),
  text("FilterOptions", "selected menu title", "ink", "surfaceSelected"),
  text("FilterOptions", "selected menu description", "inkDim", "surfaceSelected"),
  text("FilterOptions", "menu title on surface", "ink", "surface"),
  text("FilterOptions", "menu description on surface", "inkDim", "surface"),
  text("FilterOptions", "chosen pill", "good", "goodTint"),
  text("FilterOptions", "mini day number, good", "inkSoft", "goodTintAlt"),
  text("FilterOptions", "mini day price, good", "good", "goodTintAlt"),
  text("FilterOptions", "mini day number, okay", "inkSoft", "warnTint"),
  text("FilterOptions", "mini day price, okay", "warn", "warnTint"),
  text("FilterOptions", "mini day number, avoid", "inkSoft", "badTint"),
  text("FilterOptions", "mini day price, avoid", "bad", "badTint"),
  mark("FilterOptions", "chosen check mark on selected item", "good", "surfaceSelected"),
  mark("FilterOptions", "chip icon on surface", "ink", "surface"),
  mark("FilterOptions", "switch off, track on surface", "borderStrong", "surface"),
  mark("FilterOptions", "switch off, knob on track", "knob", "borderStrong"),
];

/**
 * A pair the canvases ship below its WCAG 2.2 AA threshold. It is accepted only while its measured
 * ratio in that palette is exactly the recorded one; the test also fails if an entry goes stale.
 * Token values are never changed to clear an entry. The pull request lists the same entries.
 */
export interface Exception {
  readonly canvas: CanvasName;
  readonly usage: string;
  readonly foreground: TokenName;
  readonly background: TokenName;
  readonly palette: Palette;
  readonly ratio: number;
  readonly note: string;
}

export const knownExceptions: readonly Exception[] = [
  {
    canvas: "Main",
    usage: "footer and today line on page",
    foreground: "inkFaint",
    background: "page",
    palette: "light",
    ratio: 3.23,
    note: "8A887F on F6F4EE; the same faint grey is used for today and footnote text",
  },
  {
    canvas: "Main",
    usage: "month labels and destination subtitles on surface",
    foreground: "inkFaint",
    background: "surface",
    palette: "light",
    ratio: 3.55,
    note: "8A887F on FFFFFF",
  },
  {
    canvas: "Main",
    usage: "heat cell okay on surface",
    foreground: "warnSolid",
    background: "surface",
    palette: "light",
    ratio: 1.94,
    note: "E7B23D on FFFFFF; the heat cell is one of three states, each also carries its date number and the legend names it",
  },
  {
    canvas: "Main",
    usage: "switch off, knob on track",
    foreground: "knob",
    background: "trackOff",
    palette: "light",
    ratio: 1.75,
    note: "FFFFFE on C9C3B6",
  },
  {
    canvas: "Month",
    usage: "legend dot cheaper on surface",
    foreground: "goodDot",
    background: "surface",
    palette: "light",
    ratio: 1.98,
    note: "8CC5A2 on FFFFFF; the dot sits next to its text label",
  },
  {
    canvas: "Month",
    usage: "legend dot typical on surface",
    foreground: "warnDot",
    background: "surface",
    palette: "light",
    ratio: 1.61,
    note: "EBC870 on FFFFFF; the dot sits next to its text label",
  },
  {
    canvas: "Month",
    usage: "legend dot pricier on surface",
    foreground: "badDot",
    background: "surface",
    palette: "light",
    ratio: 2.22,
    note: "E59C88 on FFFFFF; the dot sits next to its text label",
  },
  {
    canvas: "States",
    usage: "switch off, track on surface",
    foreground: "trackOff",
    background: "surface",
    palette: "light",
    ratio: 1.76,
    note: "C9C3B6 on FFFFFF; the knob position carries the state",
  },
  {
    canvas: "States",
    usage: "switch off, track on surface",
    foreground: "trackOff",
    background: "surface",
    palette: "dark",
    ratio: 2.21,
    note: "57544E on 1E1E1C",
  },
  {
    canvas: "States",
    usage: "switch off, knob on track",
    foreground: "knob",
    background: "trackOff",
    palette: "light",
    ratio: 1.75,
    note: "FFFFFE on C9C3B6",
  },
  {
    canvas: "FilterOptions",
    usage: "switch off, track on surface",
    foreground: "borderStrong",
    background: "surface",
    palette: "light",
    ratio: 1.48,
    note: "D9D4C8 on FFFFFF; the track is the border colour",
  },
  {
    canvas: "FilterOptions",
    usage: "switch off, track on surface",
    foreground: "borderStrong",
    background: "surface",
    palette: "dark",
    ratio: 1.83,
    note: "4A4844 on 1E1E1C",
  },
  {
    canvas: "FilterOptions",
    usage: "switch off, knob on track",
    foreground: "knob",
    background: "borderStrong",
    palette: "light",
    ratio: 1.48,
    note: "FFFFFE on D9D4C8",
  },
  {
    canvas: "Main",
    usage: "legend dot okay on page",
    foreground: "warnSolid",
    background: "page",
    palette: "light",
    ratio: 1.76,
    note: "E7B23D on F6F4EE; the dot sits next to its text label",
  },
  {
    canvas: "Main",
    usage: "legend dot avoid on page",
    foreground: "badSolid",
    background: "page",
    palette: "light",
    ratio: 2.91,
    note: "D9735C on F6F4EE; the dot sits next to its text label",
  },
  {
    canvas: "Main",
    usage: "switch off, track on page",
    foreground: "trackOff",
    background: "page",
    palette: "light",
    ratio: 1.6,
    note: "C9C3B6 on F6F4EE; the knob position carries the state",
  },
  {
    canvas: "Main",
    usage: "switch off, track on page",
    foreground: "trackOff",
    background: "page",
    palette: "dark",
    ratio: 2.44,
    note: "57544E on 141413",
  },
  {
    canvas: "States",
    usage: "empty-state icon on sunken fill",
    foreground: "inkFaint",
    background: "surfaceSunkenAlt",
    palette: "light",
    ratio: 2.82,
    note: "8A887F on E9E5DA; a decorative empty-state icon next to a caption",
  },
];
