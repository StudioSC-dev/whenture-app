import { describe, expect, it } from "vitest";
import { contrastRatio, flatten } from "../src/contrast.ts";
import { type TokenName, tokens } from "../src/tokens.ts";
import { darkOverrideProblems, darkValue, literalUses, loadCanvases } from "./canvas.ts";
import { measure } from "./measure.ts";
import { type Exception, knownExceptions, type Palette, pairs, thresholds } from "./pairs.ts";

const palettes: Palette[] = ["light", "dark"];

describe("contrast", () => {
  it("measures_known_ratios", () => {
    expect(contrastRatio("#000000", "#FFFFFF")).toBeCloseTo(21, 5);
    expect(contrastRatio("#777777", "#777777")).toBeCloseTo(1, 5);
    expect(flatten("#FFFFFF", 0.5, "#000000")).toBe("#808080");
  });

  it("canvas_colour_pairs_meet_aa_or_match_documented_exceptions", () => {
    const failures: string[] = [];
    const usedExceptions = new Set<Exception>();

    for (const pair of pairs) {
      const threshold = thresholds[pair.role];
      for (const palette of palettes) {
        const ratio = measure(pair, palette);
        if (ratio >= threshold) continue;
        const exception = knownExceptions.find(
          (entry) =>
            entry.canvas === pair.canvas &&
            entry.usage === pair.usage &&
            entry.palette === palette &&
            entry.foreground === pair.foreground &&
            entry.background === pair.background,
        );
        const label = `${pair.canvas} | ${pair.usage} | ${pair.foreground} on ${typeof pair.background === "string" ? pair.background : `${pair.background.over} + overlay`} | ${palette} | ${ratio}:1 (needs ${threshold}:1)`;
        if (!exception) failures.push(`below threshold and not a known exception: ${label}`);
        else if (exception.ratio !== ratio)
          failures.push(
            `exception ratio changed to ${ratio}:1, was ${exception.ratio}:1: ${label}`,
          );
        else usedExceptions.add(exception);
      }
    }

    // an exception for a pair that now passes (or no longer exists) is stale
    for (const exception of knownExceptions) {
      if (!usedExceptions.has(exception)) {
        failures.push(
          `stale exception: ${exception.canvas} | ${exception.usage} | ${exception.palette}`,
        );
      }
    }
    expect(failures).toEqual([]);
  });

  it("every_pair_uses_colours_its_canvas_defines", () => {
    const canvases = new Map(loadCanvases().map((canvas) => [canvas.name, canvas]));
    for (const pair of pairs) {
      const canvas = canvases.get(pair.canvas);
      if (!canvas) throw new Error(`unknown canvas ${pair.canvas}`);
      const names: TokenName[] = [pair.foreground];
      if (typeof pair.background === "string") names.push(pair.background);
      else names.push(pair.background.over);
      for (const name of names) {
        const { from, light, dark } = tokens[name];
        const where = `${pair.canvas} | ${pair.usage} | ${name}`;
        if (from.startsWith("--t-")) {
          if (canvas.light.has(from)) {
            expect(canvas.light.get(from), `${where} light value`).toBe(light);
            expect(darkValue(canvas, from), `${where} dark value`).toBe(dark);
          } else {
            // The canvas draws this colour as a hex literal on an icon and swaps it in dark with
            // attribute rules: the literal must be drawn on an element, and both dark blocks must
            // target that attribute and literal and set the token's dark value.
            const uses = literalUses(canvas).filter((use) => use.hex === light);
            expect(uses.length, `${where} literal is drawn on an element`).toBeGreaterThan(0);
            for (const use of uses) {
              expect(darkOverrideProblems(canvas, use, dark), where).toEqual([]);
            }
          }
        } else {
          expect(canvas.text.toUpperCase(), `${where} literal is on the canvas`).toContain(from);
        }
      }
    }
  });
});
