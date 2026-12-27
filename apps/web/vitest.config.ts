import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { parseWebBuildConfig, webBuildDefines } from "./build-config.ts";

export default defineConfig({
  // Unit tests run the home build's constants; the cloud build is exercised by built bundles.
  define: webBuildDefines(parseWebBuildConfig({})),
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["./test/helpers/global-setup.ts"],
    hookTimeout: 120_000,
    testTimeout: 60_000,
  },
});
