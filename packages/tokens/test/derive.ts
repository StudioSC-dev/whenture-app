import { type TokenName, tokenNames, tokens } from "../src/tokens.ts";
import type { Canvas } from "./canvas.ts";

/** A colour as written in a canvas: a theme variable, a hex literal, or a translucent layer. */
type Colour =
  | { readonly kind: "token"; readonly names: readonly TokenName[] }
  | { readonly kind: "overlay" };

export interface DerivedPair {
  readonly canvas: string;
  /** More than one token when a hex literal could be read as several (for example the knob white). */
  readonly foregrounds: readonly TokenName[];
  readonly backgrounds: readonly TokenName[];
  /** `text`: an element with its own text; `mark`: a dot, cell, switch or icon shape. */
  readonly role: "text" | "mark";
  /** Where it came from, for failure messages. */
  readonly source: string;
}

/** Elements that are state indicators drawn with a background fill and no text. */
const indicatorClasses = new Set(["legendDot", "cell", "switch", "knob"]);
const voidTags = new Set(["meta", "br", "img", "input", "link", "stop"]);
const shapeTags = new Set(["path", "circle", "rect", "line", "polyline", "polygon", "ellipse"]);

interface Rule {
  readonly parts: ReadonlyArray<{ tag: string; classes: string[] }>;
  readonly decl: ReadonlyMap<string, string>;
  readonly order: number;
}

function stripBlocks(css: string, opener: RegExp): string {
  let out = css;
  for (;;) {
    const match = opener.exec(out);
    if (!match) return out;
    let depth = 0;
    let end = match.index + match[0].length - 1;
    for (; end < out.length; end++) {
      if (out[end] === "{") depth++;
      else if (out[end] === "}" && --depth === 0) break;
    }
    out = out.slice(0, match.index) + out.slice(end + 1);
  }
}

function parseDecl(body: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of body.matchAll(/([a-z-]+)\s*:\s*([^;]+)/g)) {
    map.set(match[1] ?? "", (match[2] ?? "").trim());
  }
  return map;
}

/**
 * Plain rules from the canvas `<style>`: no media blocks (the dark overrides), no pseudo-class,
 * attribute or child selectors (those are not derived; see the report in the test).
 */
function parseRules(text: string): Rule[] {
  const styles = [...text.matchAll(/<style>([\s\S]*?)<\/style>/g)]
    .map((m) => m[1] ?? "")
    .join("\n");
  const css = stripBlocks(styles.replace(/\/\*[\s\S]*?\*\//g, ""), /@media[^{]*\{/);
  const rules: Rule[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const selector of (match[1] ?? "").split(",").map((s) => s.trim())) {
      if (/[:[>+~]/.test(selector) || selector === "") continue;
      const parsed = selector.split(/\s+/).map((part) => /^([a-z0-9]*)((?:\.[\w-]+)*)$/.exec(part));
      if (parsed.some((m) => m === null || (m[1] === "" && m[2] === ""))) continue;
      // `.dark` and `.light` rules are the dark overrides; the derivation is palette independent
      if (parsed.some((m) => /\.(dark|light)\b/.test(m?.[2] ?? ""))) continue;
      const parts = parsed.map((m) => ({
        tag: m?.[1] ?? "",
        classes: (m?.[2] ?? "").split(".").filter(Boolean),
      }));
      rules.push({ parts, decl: parseDecl(match[2] ?? ""), order: rules.length });
    }
  }
  return rules;
}

interface Node {
  readonly tag: string;
  readonly staticClasses: string[];
  readonly dynamic: boolean;
  readonly inline: ReadonlyMap<string, string>;
  readonly attrs: ReadonlyMap<string, string>;
  text: boolean;
}

/** Classes count 10 and tags 1 per selector part, summed: enough to order these simple selectors. */
function specificity(rule: Rule): number {
  return rule.parts.reduce((sum, part) => sum + part.classes.length * 10 + (part.tag ? 1 : 0), 0);
}

function matchesChain(
  rule: Rule,
  chain: ReadonlyArray<{ tag: string; classes: string[] }>,
): boolean {
  const last = rule.parts[rule.parts.length - 1];
  const tail = chain[chain.length - 1];
  const fits = (
    part: { tag: string; classes: string[] },
    node: { tag: string; classes: string[] },
  ) =>
    (part.tag === "" || part.tag === node.tag) &&
    part.classes.every((c) => node.classes.includes(c));
  if (!last || !tail || !fits(last, tail)) return false;
  let i = chain.length - 2;
  for (let p = rule.parts.length - 2; p >= 0; p--) {
    const part = rule.parts[p];
    while (i >= 0 && part && !fits(part, chain[i] as { tag: string; classes: string[] })) i--;
    if (i < 0) return false;
    i--;
  }
  return true;
}

function resolveTokens(value: string): Colour | undefined {
  const variable = /var\((--t-[0-9a-f]+)/.exec(value);
  if (variable) {
    const names = tokenNames.filter((n) => tokens[n].from === variable[1]);
    return names.length ? { kind: "token", names } : undefined;
  }
  const hex = /#[0-9A-Fa-f]{6}\b/.exec(value);
  if (hex) {
    const upper = hex[0].toUpperCase();
    const literal = tokenNames.filter((n) => tokens[n].from === upper);
    const names = literal.length ? literal : tokenNames.filter((n) => tokens[n].light === upper);
    return names.length ? { kind: "token", names } : undefined;
  }
  if (/rgba\(/.test(value)) return { kind: "overlay" };
  return undefined;
}

/** Derives every text and mark pairing from one canvas's markup and CSS. */
export function derivePairs(canvas: Canvas): DerivedPair[] {
  const rules = parseRules(canvas.text);
  const body = canvas.text
    .split("</helmet>")
    .slice(-1)[0]
    ?.replace(/<!--[\s\S]*?-->/g, "") as string;

  // Classes a state variant can add on top of a node's static ones (the canvas sets them from data).
  const extrasFor = (staticClasses: string[]): string[][] => {
    const extras = new Set<string>();
    for (const rule of rules) {
      for (const part of rule.parts) {
        if (staticClasses.every((c) => part.classes.includes(c))) {
          for (const c of part.classes) if (!staticClasses.includes(c)) extras.add(c);
        }
      }
    }
    return [[], ...[...extras].map((c) => [c])];
  };

  const out = new Map<string, DerivedPair>();
  const stack: Node[] = [];

  const variants = (): string[][][] => {
    let combos: string[][][] = [[]];
    for (const node of stack) {
      const options = node.dynamic ? extrasFor(node.staticClasses) : [[]];
      combos = combos.flatMap((combo) => options.map((option) => [...combo, option]));
    }
    return combos;
  };

  const emit = (pair: DerivedPair): void => {
    out.set(`${pair.foregrounds.join("/")}|${pair.backgrounds.join("/")}|${pair.role}`, pair);
  };

  const analyse = (el: Node, role: "text" | "mark", shapeColour?: string): void => {
    for (const combo of variants()) {
      const chain = stack.map((node, i) => ({
        tag: node.tag,
        classes: [...node.staticClasses, ...(combo[i] ?? [])],
      }));
      const decls = stack.map((node, i) => {
        const merged = new Map<string, string>();
        const here = chain.slice(0, i + 1);
        const matching = rules
          .filter((rule) => matchesChain(rule, here))
          .sort((a, b) => specificity(a) - specificity(b) || a.order - b.order);
        for (const rule of matching) for (const [k, v] of rule.decl) merged.set(k, v);
        for (const [k, v] of node.inline) merged.set(k, v);
        return merged;
      });
      const colourAt = (index: number): Colour | undefined | "ua" => {
        for (let i = index; i >= 0; i--) {
          const value = decls[i]?.get("color");
          if (value !== undefined) return resolveTokens(value);
          if (stack[i]?.tag === "button") return "ua";
        }
        return undefined;
      };
      const backgroundAbove = (index: number): TokenName[] => {
        // the nearest ancestor with a background, treating a translucent layer as no change
        for (let i = index; i >= 0; i--) {
          const value = decls[i]?.get("background") ?? decls[i]?.get("background-color");
          if (value === undefined) continue;
          const colour = resolveTokens(value);
          if (colour?.kind === "token") return [...colour.names];
        }
        return ["page"];
      };
      const last = stack.length - 1;
      const own = decls[last];
      const label = `${el.tag}.${chain[last]?.classes.join(".")} <${stack.map((n) => `${n.tag}.${n.staticClasses.join(".")}`).join(" > ")}>`;
      let foregrounds: TokenName[] = [];
      let backgrounds: TokenName[] = [];
      if (role === "text") {
        const colour = colourAt(last);
        if (colour === undefined || colour === "ua" || colour.kind !== "token") continue;
        foregrounds = [...colour.names];
        backgrounds = backgroundAbove(last);
      } else if (shapeColour !== undefined) {
        const colour = shapeColour === "currentColor" ? colourAt(last) : resolveTokens(shapeColour);
        if (colour === undefined || colour === "ua" || colour.kind !== "token") continue;
        foregrounds = [...colour.names];
        backgrounds = backgroundAbove(last);
      } else {
        const value = own?.get("background") ?? own?.get("background-color");
        const colour = value === undefined ? undefined : resolveTokens(value);
        if (colour?.kind !== "token") continue;
        foregrounds = [...colour.names];
        backgrounds = backgroundAbove(last - 1);
      }
      emit({ canvas: canvas.name, foregrounds, backgrounds, role, source: label });
    }
  };

  const tagPattern = /<(\/?)([a-zA-Z][\w-]*)((?:[^>"]|"[^"]*")*?)(\/?)>|([^<]+)/g;
  for (const match of body.matchAll(tagPattern)) {
    const [, closing, tag, rawAttrs, selfClosing, textRun] = match;
    if (textRun !== undefined) {
      if (textRun.trim() !== "" && stack.length > 0) {
        const top = stack[stack.length - 1] as Node;
        if (!["style", "script"].includes(top.tag) && !top.text) {
          top.text = true;
          analyse(top, "text");
        }
      }
      continue;
    }
    if (!tag) continue;
    if (closing) {
      stack.pop();
      continue;
    }
    const attrs = new Map<string, string>();
    for (const a of (rawAttrs ?? "").matchAll(/([\w:-]+)="([^"]*)"/g)) {
      attrs.set(a[1] ?? "", a[2] ?? "");
    }
    const classTokens = (attrs.get("class") ?? "").split(/\s+/).filter(Boolean);
    const node: Node = {
      tag,
      staticClasses: classTokens.filter((c) => !c.startsWith("{{")),
      dynamic: classTokens.some((c) => c.includes("{{")),
      inline: parseDecl(attrs.get("style") ?? ""),
      attrs,
      text: false,
    };
    const isVoid = voidTags.has(tag) || shapeTags.has(tag) || selfClosing === "/";
    stack.push(node);
    if (tag === "style" || tag === "script") {
      // content is skipped by the text rule above
    }
    if (node.staticClasses.some((c) => indicatorClasses.has(c))) analyse(node, "mark");
    if (shapeTags.has(tag)) {
      for (const name of ["stroke", "fill"]) {
        const value = attrs.get(name);
        if (value && value !== "none") analyse(node, "mark", value);
      }
    }
    if (isVoid) stack.pop();
  }
  return [...out.values()];
}
