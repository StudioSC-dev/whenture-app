import { describe, expect, it } from "vitest";
import { type TokenName, tokenNames, tokens } from "../src/tokens.ts";
import { darkOverrideProblems, literalUses, loadCanvases, parseCanvas } from "./canvas.ts";

/** Drawn literals the canvases keep fixed in dark on purpose, with the reason. */
const fixedInDark: ReadonlyArray<{ canvas: string; hex: string; reason: string }> = [
  {
    canvas: "Main",
    hex: "#D9735C",
    reason: "the brand compass needle: a decorative logo mark the canvases never recolour",
  },
  {
    canvas: "Month",
    hex: "#D9735C",
    reason: "the brand compass needle: a decorative logo mark the canvases never recolour",
  },
  {
    canvas: "States",
    hex: "#D9735C",
    reason: "the brand compass needle: a decorative logo mark the canvases never recolour",
  },
  {
    canvas: "States",
    hex: "#C2662D",
    reason: "a decorative heart icon with no token",
  },
];

function tokenFor(hex: string): TokenName | undefined {
  const literal = tokenNames.find((name) => tokens[name].from === hex);
  return literal ?? tokenNames.find((name) => tokens[name].light === hex);
}

describe("drawn literals", () => {
  it("drawn_icon_literals_are_swapped_in_dark_by_rules_that_target_them", () => {
    const used = new Set<string>();
    for (const canvas of loadCanvases()) {
      for (const use of literalUses(canvas)) {
        const fixed = fixedInDark.find(
          (entry) => entry.canvas === canvas.name && entry.hex === use.hex,
        );
        if (fixed) {
          used.add(`${fixed.canvas}${fixed.hex}`);
          continue;
        }
        const name = tokenFor(use.hex);
        expect(name, `${canvas.name} ${use.attr} ${use.hex} maps to a token`).toBeDefined();
        if (!name) continue;
        const { light, dark } = tokens[name];
        expect(light, `${name} light`).toBe(use.hex);
        // a token that is the same in both palettes needs no override
        if (dark === light) continue;
        expect(darkOverrideProblems(canvas, use, dark), `${canvas.name} ${name}`).toEqual([]);
      }
    }
    // an exclusion for a literal no canvas draws any more is stale
    for (const entry of fixedInDark) {
      expect(used.has(`${entry.canvas}${entry.hex}`), `${entry.canvas} ${entry.hex}`).toBe(true);
    }
  });

  it("dark_override_check_fails_when_a_rule_targets_another_literal_or_a_block_lacks_it", () => {
    const sheet = (classRule: string, mediaRule: string): string => `<style>
  .app { --t-111111: #111111; }
  @media (prefers-color-scheme: dark) {
  .app:not(.light) { --t-111111: #222222; }
  ${mediaRule}
  }
  .app.dark { --t-111111: #222222; }
  ${classRule}
</style></helmet><svg><path d="M0 0" stroke="#7A5200"/></svg>`;
    const good = (rule: string): string => `.app.dark ${rule} { stroke: #F0C878; }`;
    const goodMedia = (rule: string): string => `.app:not(.light) ${rule} { stroke: #F0C878; }`;
    const check = (text: string): string[] => {
      const canvas = parseCanvas("States", text);
      const [use] = literalUses(canvas);
      if (!use) throw new Error("no literal use found");
      return darkOverrideProblems(canvas, use, "#F0C878");
    };

    const match = '[stroke="#7A5200"]';
    expect(check(sheet(good(match), goodMedia(match)))).toEqual([]);

    // the dark rules target a different literal than the icon uses
    const other = '[stroke="#7A5201"]';
    expect(check(sheet(good(other), goodMedia(other)))).toHaveLength(2);
    // the rule targets the same colour through a different attribute
    const fillRule = '[fill="#7A5200"]';
    expect(check(sheet(good(fillRule), goodMedia(fillRule)))).toHaveLength(2);
    // missing from the class block only, then from the media block only
    expect(check(sheet("", goodMedia(match)))).toEqual([
      expect.stringContaining("class block: no dark rule"),
    ]);
    expect(check(sheet(good(match), ""))).toEqual([
      expect.stringContaining("media block: no dark rule"),
    ]);
    // a correct rule followed by a later one with the same selector and another colour: the later wins
    expect(
      check(sheet(`${good(match)} .app.dark ${match} { stroke: #000000; }`, goodMedia(match))),
    ).toEqual([expect.stringContaining("rule sets #000000, expected #F0C878")]);
    // the rule exists but sets another colour
    expect(check(sheet(`.app.dark ${match} { stroke: #000000; }`, goodMedia(match)))).toEqual([
      expect.stringContaining("expected #F0C878"),
    ]);
  });
});
