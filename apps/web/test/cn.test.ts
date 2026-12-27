import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { cn } from "@/lib/utils";
import { read } from "./helpers/files.ts";
import { webRoot } from "./helpers/paths.ts";

type Group = "text" | "shadow" | "ease" | "spacing";

/**
 * The names a `@theme inline` block adds to the size, shadow, easing and spacing groups. A
 * companion value (a second `--` in the name, such as `--text-hero--line-height`) is not a name.
 */
function themeNames(css: string): Record<Group, string[]> {
  const block = /@theme inline\s*\{([^}]*)\}/.exec(css);
  if (!block?.[1]) throw new Error("no @theme inline block");
  const names: Record<Group, string[]> = { text: [], shadow: [], ease: [], spacing: [] };
  for (const match of block[1].matchAll(/^\s*--(text|shadow|ease|spacing)-([^:\s]+)\s*:/gm)) {
    const group = match[1] as Group;
    const name = match[2] ?? "";
    if (name.includes("--") || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) continue;
    names[group].push(name);
  }
  return names;
}

/** For each group, the Tailwind name of the same group a theme name must replace, and back. */
const sameGroup: Record<Group, { tailwind: string; prefix: string }> = {
  text: { tailwind: "text-sm", prefix: "text-" },
  shadow: { tailwind: "shadow-sm", prefix: "shadow-" },
  ease: { tailwind: "ease-out", prefix: "ease-" },
  spacing: { tailwind: "h-4", prefix: "h-" },
};

/** A colour of the same prefix, which must stay beside a size or a shadow. */
const colourBeside: Partial<Record<Group, string>> = { text: "text-ink", shadow: "shadow-ink" };

/** The theme names `cn` does not merge as their group, so none is reported for a correct `cn`. */
function namesCnMisreads(css: string): string[] {
  const misread = new Set<string>();
  for (const [group, names] of Object.entries(themeNames(css)) as [Group, string[]][]) {
    const { tailwind, prefix } = sameGroup[group];
    for (const name of names) {
      const own = `${prefix}${name}`;
      if (cn(tailwind, own) !== own) misread.add(name);
      if (cn(own, tailwind) !== tailwind) misread.add(name);
      const colour = colourBeside[group];
      if (colour) {
        if (cn(own, colour) !== `${own} ${colour}`) misread.add(name);
        if (cn(colour, own) !== `${colour} ${own}`) misread.add(name);
      }
    }
  }
  return [...misread];
}

describe("the cn helper knows the app's own theme names", () => {
  test("cn keeps text-hero beside a text colour and treats it as a size", () => {
    expect(cn("text-hero", "text-ink")).toBe("text-hero text-ink");
    expect(cn("text-sm", "text-hero")).toBe("text-hero");
  });

  test("cn knows the elevations", () => {
    expect(cn("shadow-sm", "shadow-glow")).toBe("shadow-glow");
    expect(cn("shadow-e1", "shadow-none")).toBe("shadow-none");
    expect(cn("shadow-e3", "shadow-ink")).toBe("shadow-e3 shadow-ink");
    expect(cn("shadow-e1", "shadow-e3")).toBe("shadow-e3");
  });

  test("cn knows the soft easing", () => {
    expect(cn("ease-out", "ease-out-soft")).toBe("ease-out-soft");
  });

  test("cn knows every size, shadow, easing and spacing name the app's theme adds", () => {
    const css = read(join(webRoot, "src/styles/app.css"));
    const names = themeNames(css);
    // The theme's names today; a name added later is checked the same way.
    expect(names.text).toContain("hero");
    expect(names.shadow).toEqual(expect.arrayContaining(["e1", "e3", "glow"]));
    expect(names.ease).toContain("out-soft");
    expect(names.spacing).toContain("ctl");
    expect(names.text).not.toContain("hero--line-height");
    expect(namesCnMisreads(css)).toEqual([]);
  });

  test("the theme name check reports a name cn does not know", () => {
    const madeUp = "@theme inline {\n  --text-giant: 6rem;\n  --text-giant--line-height: 1;\n}\n";
    expect(themeNames(madeUp).text).toEqual(["giant"]);
    expect(namesCnMisreads(madeUp)).toEqual(["giant"]);
  });

  test("cn still merges the names it already knew", () => {
    expect(cn("h-ctl", "h-11")).toBe("h-11");
    expect(cn("text-ink", "text-bad")).toBe("text-bad");
  });
});
