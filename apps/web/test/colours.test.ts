import { join } from "node:path";
import {
  aliasNames,
  isIdentityAlias,
  toAliasCssName,
  toCssName,
  tokenNames,
} from "@whenture/tokens";
import { describe, expect, test } from "vitest";
import { listFiles, read } from "./helpers/files.ts";
import { webRoot } from "./helpers/paths.ts";

const srcDir = join(webRoot, "src");
const sources = listFiles(srcDir);

/** The body of the `@theme inline { ... }` block, found by brace matching, or null. */
function themeBlock(css: string): string | null {
  const open = css.indexOf("@theme inline {");
  if (open < 0) return null;
  let depth = 0;
  for (let i = css.indexOf("{", open); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(css.indexOf("{", open) + 1, i);
  }
  return null;
}

function mappings(block: string): string[][] {
  return [...block.matchAll(/^\s*(--color-[a-z0-9-]+): var\((--color-[a-z0-9-]+)\);$/gm)].map(
    (m) => [m[1] ?? "", m[2] ?? ""],
  );
}

describe("app source uses only token colours", () => {
  test("the Tailwind colour theme maps every token, the scrim and every library alias to a token variable", () => {
    const block = themeBlock(read(join(srcDir, "styles/app.css")));
    expect(block, "an @theme inline block").not.toBeNull();
    expect(block).toContain("--color-*: initial;");
    const names = [
      ...tokenNames.map(toCssName),
      "--color-scrim",
      // `border` is a token's own name, so it is there already
      ...aliasNames.filter((name) => !isIdentityAlias(name)).map(toAliasCssName),
    ];
    expect(mappings(block ?? "")).toEqual(names.map((name) => [name, name]));
  });

  test("mappings outside the @theme inline block do not count", () => {
    const line = "  --color-page: var(--color-page);";
    const inside = `@theme inline {\n  --color-*: initial;\n${line}\n}\n`;
    expect(mappings(themeBlock(inside) ?? "")).toEqual([["--color-page", "--color-page"]]);
    const moved = `@theme inline {\n  --color-*: initial;\n}\n:root {\n${line}\n}\n`;
    expect(mappings(themeBlock(moved) ?? "")).toEqual([]);
    const otherSelector = `@theme {\n${line}\n}\n`;
    expect(themeBlock(otherSelector)).toBeNull();
  });

  test("the committed token stylesheet is imported exactly once, at the app root", () => {
    // Count the statements themselves: JS imports and CSS @imports, in every source file.
    const statement =
      /(?:\bimport\s+(?:[^;"']*\s+from\s+)?|@import\s+(?:url\()?)["'][^"']*tokens\.css["']/g;
    const found = sources.flatMap((file) =>
      (read(file).match(statement) ?? []).map((text) => ({ file, text })),
    );
    expect(found).toEqual([
      { file: join(srcDir, "main.tsx"), text: 'import "@whenture/tokens/tokens.css"' },
    ]);
    // And no other mention of the stylesheet (a link tag, a relative path, a dynamic import).
    const mentions = sources.flatMap((file) => read(file).match(/tokens\.css/g) ?? []);
    expect(mentions).toHaveLength(1);
  });

  test("no file under apps/web/src has a raw hex, rgb(, rgba(, hsl( or hsla( colour literal", () => {
    const literal = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla)\s*\(/;
    const offenders = sources.filter((file) => literal.test(read(file)));
    expect(offenders).toEqual([]);
  });

  test("the literal check would catch a literal", () => {
    const literal = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla)\s*\(/;
    for (const sample of ["color: #fff;", "a { color: #F6F4EE }", "rgb(1,2,3)", "hsl (0 0% 0%)"]) {
      expect(literal.test(sample), sample).toBe(true);
    }
  });
});
