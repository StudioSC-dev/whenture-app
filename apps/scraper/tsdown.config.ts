import { defineConfig } from "tsdown";

// One file, dist/main.js. Workspace packages ship as TypeScript source, so they are bundled in;
// npm dependencies (playwright, zod) stay external and are installed in the image.
export default defineConfig({
  entry: { main: "src/main.ts" },
  format: "esm",
  platform: "node",
  target: "node24",
  outDir: "dist",
  fixedExtension: false,
  dts: false,
  clean: true,
  deps: { alwaysBundle: [/^@whenture\//] },
});
