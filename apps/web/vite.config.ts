import { fileURLToPath } from "node:url";
import optimizeLocales from "@react-aria/optimize-locales-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { tokens } from "@whenture/tokens";
import { defineConfig, type ProxyOptions } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { navigationDenylist, parseWebBuildConfig, webBuildDefines } from "./build-config.ts";

/** Where `/v1` goes in dev and in `vite preview`. The API listens on localhost; no CORS change needed. */
const API_PROXY_TARGET = process.env.WEB_API_PROXY_TARGET ?? "http://127.0.0.1:8787";

const apiProxy: Record<string, ProxyOptions> = {
  "/v1": { target: API_PROXY_TARGET, changeOrigin: false },
};

/** Profile, dev sign-in and OpenID Connect settings, compiled in as constants (build-config.ts). */
const buildConfig = parseWebBuildConfig(process.env);

export default defineConfig({
  define: webBuildDefines(buildConfig),
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  plugins: [
    // The app is in English only, so React Aria's strings for every other language are left out.
    { ...optimizeLocales.vite({ locales: ["en-US"] }), enforce: "pre" },
    react(),
    tailwindcss(),
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: false,
      manifest: {
        name: "Whenture",
        short_name: "Whenture",
        display: "standalone",
        start_url: "/",
        theme_color: tokens.page.light,
        background_color: tokens.page.light,
      },
      workbox: {
        // The app shell and its fonts only. There is no runtime caching rule, so no API response is
        // ever cached.
        globPatterns: ["**/*.{html,js,css,woff2}"],
        // The airport table is fetched only when a flight form opens (docs/adr/0006-airport-table.md).
        globIgnores: ["**/airport-table-*"],
        navigateFallback: "index.html",
        navigateFallbackDenylist: [navigationDenylist(buildConfig.profile)],
        runtimeCaching: [],
      },
    }),
  ],
  server: { proxy: apiProxy },
  preview: { proxy: apiProxy },
});
