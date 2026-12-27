import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { expect, test } from "@playwright/test";
import {
  DESTINATION_ID,
  MONTH_URL,
  monthBody,
  signIn,
  signOut as signOutFromMenu,
} from "./helpers.ts";

const DIST = join(import.meta.dirname, "..", "dist");
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
};

/**
 * A real HTTP server (page.route would switch the browser HTTP cache off, which is the thing under
 * test). It serves the built app and answers the month request the way the API does: private,
 * max-age=300, no Vary header, one body per bearer.
 */
function startStub(): Promise<{ server: Server; origin: string; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    if (url.pathname.startsWith("/v1/")) {
      const auth = String(req.headers.authorization ?? "");
      seen.push(auth);
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "private, max-age=300",
      });
      res.end(
        JSON.stringify({ ...monthBody, days: auth.endsWith("bearer-b") ? [] : monthBody.days }),
      );
      return;
    }
    let file = normalize(join(DIST, url.pathname));
    if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) {
      file = join(DIST, "index.html");
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, origin: `http://127.0.0.1:${port}`, seen });
    });
  });
}

test.describe("authenticated requests bypass the browser HTTP cache", () => {
  test("a second bearer's month request reaches the server despite max-age", async ({ page }) => {
    const { server, origin, seen } = await startStub();
    try {
      await page.goto(origin + MONTH_URL);
      await signIn(page, "bearer-a");
      await expect(page.getByTestId("month-days")).toHaveAttribute("data-day-count", "1");
      expect(seen).toEqual(["Bearer bearer-a"]);

      await signOutFromMenu(page);
      await signIn(page, "bearer-b");
      await expect(page.getByTestId("month-days")).toHaveAttribute("data-day-count", "0");
      expect(seen).toEqual(["Bearer bearer-a", "Bearer bearer-b"]);
      expect(DESTINATION_ID).toBeTruthy();
    } finally {
      server.close();
    }
  });
});
