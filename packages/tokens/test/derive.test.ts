import { describe, expect, it } from "vitest";
import type { TokenName } from "../src/tokens.ts";
import { loadCanvases } from "./canvas.ts";
import { type DerivedPair, derivePairs } from "./derive.ts";
import { type PairRole, pairs } from "./pairs.ts";

/**
 * A derived pairing that is deliberately not in the inventory, with the reason. An entry that
 * matches nothing derived is stale and fails the test.
 */
interface Exclusion {
  readonly canvas: string;
  readonly role: PairRole;
  readonly foreground: TokenName;
  readonly background: TokenName;
  readonly reason: string;
}

const exclusions: readonly Exclusion[] = [
  {
    canvas: "Month",
    role: "mark",
    foreground: "badSolid",
    background: "page",
    reason: "the brand compass needle in the top bar: a decorative logo mark, aria-hidden",
  },
  {
    canvas: "States",
    role: "mark",
    foreground: "badSolid",
    background: "page",
    reason: "the brand compass needle in the top bar: a decorative logo mark, aria-hidden",
  },
  {
    canvas: "Main",
    role: "mark",
    foreground: "knob",
    background: "page",
    reason:
      "a switch knob with no on or off class: the derivation's no-state variant, which the canvas never renders (on and off are inventoried)",
  },
  {
    canvas: "States",
    role: "mark",
    foreground: "knob",
    background: "surface",
    reason:
      "a switch knob with no on or off class: the derivation's no-state variant, which the canvas never renders (on and off are inventoried)",
  },
];

const backgroundOf = (pair: (typeof pairs)[number]): TokenName =>
  typeof pair.background === "string" ? pair.background : pair.background.over;

function inInventory(derived: DerivedPair): boolean {
  return pairs.some(
    (pair) =>
      pair.canvas === derived.canvas &&
      pair.role === derived.role &&
      derived.foregrounds.includes(pair.foreground) &&
      derived.backgrounds.includes(backgroundOf(pair)),
  );
}

function excludedBy(derived: DerivedPair): Exclusion | undefined {
  return exclusions.find(
    (entry) =>
      entry.canvas === derived.canvas &&
      entry.role === derived.role &&
      derived.foregrounds.includes(entry.foreground) &&
      derived.backgrounds.includes(entry.background),
  );
}

describe("pair inventory", () => {
  it("every_pair_derived_from_the_canvases_is_inventoried_or_excluded_with_a_reason", () => {
    const missing: string[] = [];
    const used = new Set<Exclusion>();
    let derivedCount = 0;
    for (const canvas of loadCanvases()) {
      const derived = derivePairs(canvas);
      derivedCount += derived.length;
      for (const pair of derived) {
        if (inInventory(pair)) continue;
        const exclusion = excludedBy(pair);
        if (exclusion) used.add(exclusion);
        else {
          missing.push(
            `${pair.canvas} | ${pair.role} | ${pair.foregrounds.join("/")} on ${pair.backgrounds.join("/")} | ${pair.source}`,
          );
        }
      }
    }
    expect(derivedCount, "the derivation finds pairs").toBeGreaterThan(80);
    expect(missing, "derived pairs missing from the inventory").toEqual([]);
    const stale = exclusions.filter((entry) => !used.has(entry));
    expect(stale, "exclusions that match no derived pair").toEqual([]);
  });

  it("every_inventory_entry_matches_a_derived_usage_or_is_hand_inventoried_with_a_reason", () => {
    const derivedByCanvas = new Map<string, DerivedPair[]>(
      loadCanvases().map((canvas) => [canvas.name, derivePairs(canvas)]),
    );
    const unmatched: string[] = [];
    const wronglyMarked: string[] = [];
    for (const pair of pairs) {
      const matches = (derivedByCanvas.get(pair.canvas) ?? []).some(
        (derived) =>
          derived.role === pair.role &&
          derived.foregrounds.includes(pair.foreground) &&
          derived.backgrounds.includes(backgroundOf(pair)),
      );
      const label = `${pair.canvas} | ${pair.role} | ${pair.usage} | ${pair.foreground} on ${backgroundOf(pair)}`;
      if (!matches && pair.handInventoried === undefined) unmatched.push(label);
      if (matches && pair.handInventoried !== undefined) wronglyMarked.push(label);
      if (pair.handInventoried !== undefined) {
        expect(pair.handInventoried.length, `${label} reason`).toBeGreaterThan(10);
      }
    }
    expect(unmatched, "inventory entries no derived usage matches").toEqual([]);
    expect(wronglyMarked, "hand-inventoried entries the derivation does see").toEqual([]);
  });
});
