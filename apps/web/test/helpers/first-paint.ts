import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { read } from "./files.ts";

/*
 * What a build loads before its first paint, and how large it is. Two size tests use it: the home
 * build's (test/size.test.ts) and the cloud builds' (test/cloud/cloud-e2e.test.ts). The browser
 * suites check the font lists below against what the first views really request.
 */

export type BuildName = "home" | "cloud" | "cloud-dev";

/**
 * Each build's first-paint size before the component library, in bytes. Measured on commit 12eeda4
 * the way `gzipSize` does it: `gzip -9 -c <file> | wc -c`, file by file.
 */
export const BASE_BYTES: Record<BuildName, number> = {
  home: 209_887,
  cloud: 261_159,
  "cloud-dev": 261_676,
};

/** What the component library, its CSS and the fonts may add to each build. */
export const ALLOWANCE_BYTES = 160_000;

/**
 * Body text and headings. The signed-out views show no medium text, and no first view shows a
 * Latin Extended character.
 */
const REGULAR_AND_SEMIBOLD = [
  "ibm-plex-sans-latin-400-normal",
  "ibm-plex-sans-latin-600-normal",
] as const;

/** The signed-in views add the shell's medium labels: the places, and New trip in the cloud. */
const WITH_MEDIUM = [
  "ibm-plex-sans-latin-400-normal",
  "ibm-plex-sans-latin-500-normal",
  "ibm-plex-sans-latin-600-normal",
] as const;

/**
 * The font files each first view requests, by name without the build's hash. The browser suites
 * fail when a view requests anything else, so the size tests count what the browser really loads.
 */
export const FIRST_VIEW_FONTS = {
  home: { year: WITH_MEDIUM },
  cloud: { "signed-out": REGULAR_AND_SEMIBOLD, trips: WITH_MEDIUM },
  "cloud-dev": { "signed-out": REGULAR_AND_SEMIBOLD, trips: WITH_MEDIUM },
} as const satisfies Record<BuildName, Record<string, readonly string[]>>;

export interface InventoryFile {
  /** The emitted path, from the build's root. */
  path: string;
  /** Compressed with `gzip -9`. */
  bytes: number;
}

/** A file's size after `gzip -9`. */
export function gzipSize(file: string): number {
  return execFileSync("gzip", ["-9", "-c", file], { maxBuffer: 64 * 1024 * 1024 }).length;
}

/** The file a reference in `from` points at. Throws when it is on another origin or missing. */
function resolveReference(dir: string, from: string, reference: string): string {
  const origin = "http://build.test";
  const url = new URL(reference, `${origin}/${relative(dir, from)}`);
  if (url.origin !== origin) throw new Error(`${relative(dir, from)} loads ${reference}`);
  const file = join(dir, decodeURIComponent(url.pathname));
  if (!existsSync(file))
    throw new Error(`${relative(dir, from)} refers to ${reference}, which the build does not have`);
  return file;
}

function attribute(tag: string, name: string): string | undefined {
  return new RegExp(`\\s${name}=["']?([^"'\\s>]+)`).exec(tag)?.[1];
}

/** The scripts and stylesheets index.html loads: entry scripts, module preloads, stylesheets. */
function roots(dir: string): { scripts: string[]; styles: string[] } {
  const index = join(dir, "index.html");
  const html = read(index).replace(/<!--[\s\S]*?-->/g, "");
  const scripts: string[] = [];
  const styles: string[] = [];
  for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/g)) {
    const src = attribute(tag, "src");
    const href = attribute(tag, "href");
    const rel = attribute(tag, "rel");
    if (tag.startsWith("<script") && src) scripts.push(resolveReference(dir, index, src));
    if (rel === "modulepreload" && href) scripts.push(resolveReference(dir, index, href));
    if (rel === "stylesheet" && href) styles.push(resolveReference(dir, index, href));
  }
  return { scripts, styles };
}

/** Static imports, named re-exports and star re-exports. A dynamic `import(` does not match. */
const SCRIPT_IMPORT =
  /\b(?:import|export)\s*(?:[^"'`()]*?\bfrom\s*)?["'`]((?:\.{1,2})?\/[^"'`]+)["'`]/g;
const STYLE_IMPORT = /@import\s*(?:url\(\s*)?["']?([^"')\s;]+)/g;

/** Adds `file` and every file it reaches through `pattern` to `reached`. */
function follow(dir: string, file: string, pattern: RegExp, reached: Set<string>): void {
  if (reached.has(file)) return;
  reached.add(file);
  const source = read(file);
  // A commented-out @import loads nothing. In a script, `/*` can sit inside a string, so it stays.
  const text = pattern === STYLE_IMPORT ? source.replace(/\/\*[\s\S]*?\*\//g, "") : source;
  for (const [, reference] of text.matchAll(pattern)) {
    if (reference) follow(dir, resolveReference(dir, file, reference), pattern, reached);
  }
}

/** The stylesheets of a build's first paint, `@import`s included. */
function styleFiles(dir: string): Set<string> {
  const reached = new Set<string>();
  for (const file of roots(dir).styles) follow(dir, file, STYLE_IMPORT, reached);
  return reached;
}

/** Every woff2 file the stylesheets of the first paint refer to, by emitted path. */
export function referencedFonts(dir: string): string[] {
  const fonts = new Set<string>();
  for (const file of styleFiles(dir)) {
    for (const [, reference] of read(file).matchAll(/url\(\s*["']?([^"')]+\.woff2)["']?\s*\)/g)) {
      if (reference) fonts.add(relative(dir, resolveReference(dir, file, reference)));
    }
  }
  return [...fonts].sort();
}

/** `assets/ibm-plex-sans-latin-400-normal-Ab12Cd34.woff2` is `ibm-plex-sans-latin-400-normal`. */
export function fontName(path: string): string {
  return path.replace(/^.*\//, "").replace(/-[\w-]{8}\.woff2$/, "");
}

/**
 * Everything a build loads before its first paint, each file once: index.html itself, with its
 * inline script, the scripts of index.html and what they import statically, the stylesheets and
 * what they import, and the listed fonts.
 */
export function firstPaintInventory(dir: string, fonts: readonly string[]): InventoryFile[] {
  const files = new Set<string>([join(dir, "index.html")]);
  for (const file of roots(dir).scripts) follow(dir, file, SCRIPT_IMPORT, files);
  for (const file of styleFiles(dir)) files.add(file);
  const referenced = referencedFonts(dir);
  for (const font of fonts) {
    const path = referenced.find((candidate) => fontName(candidate) === font);
    if (!path) throw new Error(`the build's stylesheets do not refer to the font ${font}`);
    files.add(join(dir, path));
  }
  return [...files]
    .map((file) => ({ path: relative(dir, file), bytes: gzipSize(file) }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function totalBytes(inventory: readonly InventoryFile[]): number {
  return inventory.reduce((total, { bytes }) => total + bytes, 0);
}

/** The files the service worker downloads when it installs, by emitted path. */
export function precachedPaths(dir: string): string[] {
  const list = /precacheAndRoute\(\[([\s\S]*?)\]\s*,/.exec(read(join(dir, "sw.js")))?.[1];
  if (list === undefined) throw new Error("the worker has no precache list");
  const urls = [...list.matchAll(/\burl"?\s*:\s*"([^"]+)"/g)].map((match) => match[1] ?? "");
  return [...new Set(urls)].sort();
}

function lines(files: readonly InventoryFile[]): string {
  return files.map(({ path, bytes }) => `  ${String(bytes).padStart(8)}  ${path}`).join("\n");
}

/**
 * The size of one first view against its limit, as text: its files, then what is reported and not
 * limited (the fonts loaded only when needed and everything the worker downloads).
 */
export function firstPaintReport(
  build: BuildName,
  state: string,
  dir: string,
  inventory: readonly InventoryFile[],
): string {
  const measure = (path: string) => ({ path, bytes: gzipSize(join(dir, path)) });
  const loaded = new Set(inventory.map(({ path }) => path));
  const later = referencedFonts(dir)
    .filter((path) => !loaded.has(path))
    .map(measure);
  const total = totalBytes(inventory);
  const limit = BASE_BYTES[build] + ALLOWANCE_BYTES;
  return [
    `${build}, ${state}: ${total} bytes before first paint, limit ${limit} (gzip -9)`,
    lines(inventory),
    `fonts loaded when needed, not limited: ${totalBytes(later)} bytes`,
    ...(later.length > 0 ? [lines(later)] : []),
    `downloaded by the worker when it installs, not limited: ${totalBytes(precachedPaths(dir).map(measure))} bytes`,
  ].join("\n");
}
