import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, inject, test } from "vitest";
import {
  ALLOWANCE_BYTES,
  BASE_BYTES,
  FIRST_VIEW_FONTS,
  firstPaintInventory,
  firstPaintReport,
  gzipSize,
  totalBytes,
} from "./helpers/first-paint.ts";

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A made-up build. Each file is reached in one way only, so a rule left out loses its file. */
const FIXTURE: Record<string, string> = {
  "index.html": `<!doctype html>
    <link rel="manifest" href="/manifest.webmanifest">
    <script type="module" crossorigin src="/assets/entry.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/preloaded.js">
    <link rel="stylesheet" crossorigin href="/assets/first.css">
    <link rel="stylesheet" crossorigin href="/assets/second.css">`,
  "manifest.webmanifest": "{}",
  "assets/entry.js":
    'import{a}from"./relative.js";import"/assets/root-relative.js";export{b as c}from"./named.js";export*from"./star.js";import("./later.js");a();',
  "assets/preloaded.js": 'import"./preload-child.js";',
  "assets/preload-child.js": "globalThis.child=1;",
  "assets/relative.js": "export const a=()=>{};",
  "assets/root-relative.js": "globalThis.root=1;",
  "assets/named.js": "export const b=1;",
  "assets/star.js": 'export*from"./star-child.js";',
  "assets/star-child.js": "export const d=1;",
  "assets/later.js": "export const later=1;",
  "assets/first.css":
    '@import"./imported.css";@font-face{font-family:F;src:url(/assets/face-one-Ab12Cd34.woff2)format("woff2")}@font-face{font-family:F;src:url(/assets/face-two-Ef56Gh78.woff2)format("woff2")}',
  "assets/imported.css": "a{color:red}",
  "assets/second.css": "b{color:red}",
  "assets/face-one-Ab12Cd34.woff2": "one",
  "assets/face-two-Ef56Gh78.woff2": "two",
};

/** Writes the fixture without the files in `missing`, and gives its folder. */
function fixture(...missing: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "whenture-first-paint-"));
  made.push(dir);
  for (const [path, text] of Object.entries(FIXTURE)) {
    if (missing.includes(path)) continue;
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

describe("first-paint size", () => {
  test("the inventory finds every first-paint file of a fixture build", () => {
    const dir = fixture();
    const inventory = firstPaintInventory(dir, ["face-one"]);
    expect(inventory.map(({ path }) => path)).toEqual(
      [
        "assets/entry.js",
        "assets/face-one-Ab12Cd34.woff2",
        "assets/first.css",
        "assets/imported.css",
        "assets/named.js",
        "assets/preload-child.js",
        "assets/preloaded.js",
        "assets/relative.js",
        "assets/root-relative.js",
        "assets/second.css",
        "assets/star-child.js",
        "assets/star.js",
        "index.html",
      ].sort((a, b) => a.localeCompare(b)),
    );
    expect(totalBytes(inventory)).toBe(
      inventory.reduce((total, { path }) => total + gzipSize(join(dir, path)), 0),
    );

    // A file that is referred to and missing fails, however it is reached.
    for (const path of [
      "assets/entry.js",
      "assets/preload-child.js",
      "assets/named.js",
      "assets/star-child.js",
      "assets/root-relative.js",
      "assets/second.css",
      "assets/imported.css",
      "assets/face-one-Ab12Cd34.woff2",
    ]) {
      expect(() => firstPaintInventory(fixture(path), ["face-one"]), path).toThrow(
        "which the build does not have",
      );
    }
    expect(() => firstPaintInventory(dir, ["face-three"])).toThrow("face-three");
  });

  test("the inventory counts index.html, so an inline script in it is counted", () => {
    const plain = fixture();
    const withScript = fixture();
    // About 20 kB that gzip cannot shrink much: each line a different number.
    const script = Array.from({ length: 1500 }, (_, n) => `v${n}=${(n * 7919) % 104729};`).join("");
    const html = join(withScript, "index.html");
    writeFileSync(
      html,
      FIXTURE["index.html"]?.replace("<link", `<script>${script}</script><link`) ?? "",
    );
    const before = firstPaintInventory(plain, ["face-one"]);
    const after = firstPaintInventory(withScript, ["face-one"]);
    expect(after.find(({ path }) => path === "index.html")?.bytes).toBe(gzipSize(html));
    expect(gzipSize(html)).toBeGreaterThan(gzipSize(join(plain, "index.html")) + 5_000);
    expect(totalBytes(after) - totalBytes(before)).toBe(
      gzipSize(html) - gzipSize(join(plain, "index.html")),
    );
    // Every other file is the same in both.
    expect(after.filter(({ path }) => path !== "index.html")).toEqual(
      before.filter(({ path }) => path !== "index.html"),
    );
  });

  test("the home build's first-paint assets stay within base plus 160,000 bytes", () => {
    expect(ALLOWANCE_BYTES).toBe(160_000);
    const dir = inject("buildDir");
    for (const [state, fonts] of Object.entries(FIRST_VIEW_FONTS.home)) {
      const inventory = firstPaintInventory(dir, fonts);
      const report = firstPaintReport("home", state, dir, inventory);
      console.log(report);
      expect(totalBytes(inventory), report).toBeLessThanOrEqual(BASE_BYTES.home + ALLOWANCE_BYTES);
    }
  });
});
