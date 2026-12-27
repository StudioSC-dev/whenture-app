import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { tokenNames, tokens } from "../src/tokens.ts";
import { canvasFile, darkValue, loadCanvases, packageRoot, parseCanvas } from "./canvas.ts";

const canvases = loadCanvases();
const tokensSource = readFileSync(`${packageRoot}src/tokens.ts`, "utf8");
const hex = /^#[0-9A-F]{6}$/;

function isVariable(from: string): boolean {
  return from.startsWith("--t-");
}

describe("tokens", () => {
  it("semantic_colour_roles_have_cited_light_and_dark_values", () => {
    const required = ["page", "surface", "ink", "inkMuted", "border", "good", "warn", "bad"];
    for (const name of required) expect(tokenNames, name).toContain(name);

    for (const name of tokenNames) {
      const token = tokens[name];
      expect(token.light, `${name} light`).toMatch(hex);
      expect(token.dark, `${name} dark`).toMatch(hex);

      // The citation: a comment on the line above the token with the variable and the files.
      const line = tokensSource.split("\n").findIndex((text) => text.startsWith(`  ${name}: {`));
      expect(line, `${name} has a line in tokens.ts`).toBeGreaterThan(0);
      const comment = tokensSource.split("\n")[line - 1] ?? "";
      expect(comment.startsWith("  // "), `${name} has a citation comment`).toBe(true);
      const cited = isVariable(token.from) ? token.from : `literal ${token.from}`;
      expect(comment, `${name} comment names ${cited}`).toContain(`${cited}:`);

      // The comment lists exactly the canvases that carry the source.
      const carriers = canvases
        .filter((canvas) =>
          isVariable(token.from)
            ? canvas.light.has(token.from)
            : canvas.text.toUpperCase().includes(token.from),
        )
        .map((canvas) => canvasFile(canvas.name));
      expect(carriers.length, `${name} source exists in a canvas`).toBeGreaterThan(0);
      const listed = [...comment.matchAll(/\w+\.dc\.html/g)].map((match) => match[0]);
      expect(listed.length, `${name} comment lists a file`).toBeGreaterThan(0);
      if (isVariable(token.from)) {
        expect(listed, `${name} comment lists the files that define ${cited}`).toEqual(carriers);
      } else {
        // a literal is cited for the canvas where it plays the role; it may appear elsewhere too
        for (const file of listed)
          expect(carriers, `${name} literal is in ${file}`).toContain(file);
      }
    }
  });

  it("all_canvas_variables_are_mapped_and_values_match_sources", () => {
    const mapped = new Set<string>(tokenNames.map((name) => tokens[name].from).filter(isVariable));
    expect(mapped.size, "no two tokens cite the same variable").toBe(
      tokenNames.filter((name) => isVariable(tokens[name].from)).length,
    );

    for (const canvas of canvases) {
      // every variable used on the canvas is mapped
      for (const variable of canvas.mentioned) {
        expect(mapped.has(variable), `${canvasFile(canvas.name)} uses ${variable}`).toBe(true);
      }
      // the canvas's own dark sets agree: the media query and the .dark class carry the same values
      expect(canvas.mediaDark, `${canvasFile(canvas.name)} media query dark set`).toEqual(
        canvas.dark,
      );
    }

    // values match the canvas the token cites, in both palettes
    for (const name of tokenNames) {
      const { from, light, dark } = tokens[name];
      if (!isVariable(from)) continue;
      for (const canvas of canvases) {
        const canvasLight = canvas.light.get(from);
        if (canvasLight === undefined) continue;
        const where = `${name} (${from}) in ${canvasFile(canvas.name)}`;
        expect(light, `${where} light`).toBe(canvasLight);
        expect(dark, `${where} dark`).toBe(darkValue(canvas, from));
      }
    }

    // literals are fixed: the same in both palettes and present in the file they cite
    for (const name of tokenNames) {
      const { from, light, dark } = tokens[name];
      if (isVariable(from)) continue;
      expect(light, `${name} literal light`).toBe(from);
      expect(dark, `${name} literal dark`).toBe(from);
    }
  });

  it("uppercase_canvas_variables_are_picked_up_and_reported_when_unmapped", () => {
    const text = `<style>
  .app { --t-ABCDEF: #ABCDEF; }
  @media (prefers-color-scheme: dark) {
  .app:not(.light) { --t-ABCDEF: #123456; }
  }
  .app.dark { --t-ABCDEF: #123456; }
  .x { color: var(--t-ABCDEF); }
</style>`;
    const canvas = parseCanvas("Main", text);
    expect(canvas.light.get("--t-ABCDEF")).toBe("#ABCDEF");
    expect(darkValue(canvas, "--t-ABCDEF")).toBe("#123456");
    expect(canvas.mentioned.has("--t-ABCDEF")).toBe(true);
    // no token cites it, so the mapping check in the AC3 test would report it
    const mapped = new Set<string>(tokenNames.map((name) => tokens[name].from));
    const unmapped = [...canvas.mentioned].filter((variable) => !mapped.has(variable));
    expect(unmapped).toEqual(["--t-ABCDEF"]);
  });
});
