import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generateCss } from "../src/css.ts";

export const cssPath = fileURLToPath(new URL("../dist/tokens.css", import.meta.url));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(cssPath, generateCss());
  console.log(`wrote ${cssPath}`);
}
