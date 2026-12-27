import { describe, expect, it } from "vitest";
import { generateCss } from "../src/css.ts";
import {
  fixedScales,
  scaleCss,
  themedCss,
  themedScales,
  typeStepCss,
  typeSteps,
} from "../src/scales.ts";

/** The approved values, written out here and not read from the source, so a dropped entry fails. */
const FIXED: ReadonlyArray<readonly [name: string, css: string, value: string]> = [
  ["radius", "--radius", "12px"],
  ["radiusPill", "--radius-pill", "9999px"],
  ["controlHeight", "--spacing-ctl", "44px"],
  ["fontSans", "--font-sans", '"IBM Plex Sans", system-ui, sans-serif'],
  ["fontHeading", "--font-heading", '"IBM Plex Sans", system-ui, sans-serif'],
  ["textHero", "--text-hero", "2.75rem"],
  ["textHeroLineHeight", "--text-hero--line-height", "1.09"],
  ["weightNormal", "--font-weight-normal", "400"],
  ["weightMedium", "--font-weight-medium", "500"],
  ["weightSemibold", "--font-weight-semibold", "600"],
  ["numeric", "--numeric-figures", "tabular-nums"],
  ["durationFast", "--duration-fast", "150ms"],
  ["durationBase", "--duration-base", "220ms"],
  ["durationSlow", "--duration-slow", "300ms"],
  ["easeStandard", "--ease-standard", "cubic-bezier(0.4, 0, 0.2, 1)"],
  ["easeOutSoft", "--ease-out-soft", "cubic-bezier(0.2, 0.75, 0.25, 1)"],
];

const THEMED: ReadonlyArray<readonly [name: string, css: string, light: string, dark: string]> = [
  ["e1", "--shadow-e1", "0 1px 2px #1F1F1E14, 0 1px 1px #1F1F1E0A", "0 1px 2px #00000066"],
  [
    "e3",
    "--shadow-e3",
    "0 16px 44px #1F1F1E33, 0 2px 6px #1F1F1E14",
    "0 16px 44px #000000A6, 0 2px 6px #00000066",
  ],
  ["glow", "--shadow-glow", "0 0 20px -4px #FFFFFE8C", "0 0 20px -4px #FFFFFE59"],
  ["scrim", "--color-scrim", "#1F1F1E59", "#0000008C"],
];

const TYPE_STEPS: ReadonlyArray<readonly [name: string, size: string, lineHeight: string]> = [
  ["xs", "0.75rem", "calc(1 / 0.75)"],
  ["sm", "0.875rem", "calc(1.25 / 0.875)"],
  ["base", "1rem", "calc(1.5 / 1)"],
  ["lg", "1.125rem", "calc(1.75 / 1.125)"],
  ["xl", "1.25rem", "calc(1.75 / 1.25)"],
  ["2xl", "1.5rem", "calc(2 / 1.5)"],
  ["3xl", "1.875rem", "calc(2.25 / 1.875)"],
  ["4xl", "2.25rem", "calc(2.5 / 2.25)"],
];

const css = generateCss();

/** The values a property is declared with, in file order: light, the dark system, `.dark`. */
function declared(property: string): string[] {
  return css
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${property}: `))
    .map((line) => line.slice(property.length + 2, -1));
}

describe("scales", () => {
  it("the scales hold exactly the approved names and values", () => {
    expect(
      Object.entries(fixedScales).map(([name, scale]) => [name, scale.css, scaleCss(scale.value)]),
    ).toEqual(FIXED);
    expect(
      Object.entries(themedScales).map(([name, scale]) => [
        name,
        scale.css,
        themedCss(scale.light),
        themedCss(scale.dark),
      ]),
    ).toEqual(THEMED);
  });

  it("every emitted scale is declared in exactly its blocks with its value", () => {
    const dark = css.indexOf("@media (prefers-color-scheme: dark)");
    for (const [, property, value] of FIXED) {
      expect(declared(property), property).toEqual([value]);
      // written once, in the light default block, which every theme inherits from
      expect(css.indexOf(`  ${property}: `), property).toBeLessThan(dark);
    }
    for (const [, property, light, darkValue] of THEMED) {
      expect(declared(property), property).toEqual([light, darkValue, darkValue]);
    }
  });

  it("the type steps are recorded with their line heights and not emitted", () => {
    expect(
      Object.entries(typeSteps).map(([name, step]) => {
        const { size, lineHeight } = typeStepCss(step);
        return [name, size, lineHeight];
      }),
    ).toEqual(TYPE_STEPS);
    // text-hero is the only size the stylesheet writes
    expect(css.match(/--text-[\w-]+(?=:)/g)).toEqual(["--text-hero", "--text-hero--line-height"]);
  });
});
