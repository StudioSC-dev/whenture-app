import { defineConfig, type UserConfig } from "tsdown";

/** The S3 file store, which `src/main.ts` loads only when `FILES_STORE` is `s3`. */
const S3_BLOB = "@whenture/adapters/s3-blob";

// Three single-file builds into dist/, each self-contained (no shared chunk); tsdown cleans dist/
// once before both run.
// - dist/main.js, the API. Workspace packages ship as TypeScript source, so they are bundled in.
//   drizzle-orm is bundled too: loaded from node_modules, Node reads its 178 KB package.json for
//   every one of its module files, which cost about 280 ms of cold start (budget run, API brief
//   section 7). Other npm dependencies (hono, pino, postgres, jose) stay external.
// - dist/migrate.js, the one-shot deploy step (deploy/migrate.ts), with the committed migrations
//   and the partitions SQL copied next to it into dist/db/.
// - dist/s3-blob.js, the S3 file store with the S3 client bundled in, so the image needs no S3
//   package. It is its own build because a chunk of main.js would share helpers with it, and then
//   main.js would not start alone.
const shared: UserConfig = {
  format: "esm",
  platform: "node",
  target: "node24",
  outDir: "dist",
  fixedExtension: false,
  dts: false,
  clean: true,
  deps: { alwaysBundle: [/^@whenture\//, /^drizzle-orm/] },
};

export default defineConfig([
  {
    ...shared,
    entry: { main: "src/main.ts" },
    deps: { ...shared.deps, neverBundle: [S3_BLOB] },
    outputOptions: { paths: { [S3_BLOB]: "./s3-blob.js" } },
  },
  {
    ...shared,
    entry: { migrate: "deploy/migrate.ts" },
    copy: [
      { from: "../../packages/db/migrations", to: "dist/db" },
      { from: "../../packages/db/sql/partitions.sql", to: "dist/db" },
    ],
  },
  {
    ...shared,
    entry: { "s3-blob": "../../packages/adapters/src/s3-blob/index.ts" },
    outputOptions: { codeSplitting: false },
  },
]);
