import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { MemoryBlobStore } from "@whenture/ports/fakes";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCapture, startsWithRpcGuard } from "../src/commands/capture.ts";
import type { CaptureIndex } from "../src/store/raw.ts";

// Runs only where Playwright's headless shell is installed (`pnpm exec playwright install
// --only-shell chromium`); elsewhere the recorder is covered by recorder.test.ts.
const browserAvailable = await chromium
  .launch()
  .then(async (b) => {
    await b.close();
    return true;
  })
  .catch(() => false);

const PAGE = `<!doctype html><html><body><img src="/pic.png"><script>
(async () => {
  await fetch("/api/data").then((r) => r.text());
  await new Promise((resolve) => {
    const x = new XMLHttpRequest();
    x.onload = resolve;
    x.open("GET", "/api/xhr");
    x.send();
  });
  await fetch("/redirect").then((r) => r.text());
  window.done = true;
})();
</script></body></html>`;

const hits: string[] = [];
let server: Server;
let base = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
    } else if (req.url === "/api/data") {
      res.writeHead(200, { "content-type": "application/json" }).end(')]}\'\n[["x",1]]');
    } else if (req.url === "/api/xhr" || req.url === "/api/target") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    } else if (req.url === "/redirect") {
      res.writeHead(302, { location: "/api/target" }).end();
    } else {
      res.writeHead(200, { "content-type": "image/png" }).end("png");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe.skipIf(!browserAvailable)("capture against a local page (headless shell)", () => {
  it("records document, fetch and xhr responses, survives a redirect, blocks images", async () => {
    const store = new MemoryBlobStore();
    const lines: string[] = [];
    const outcome = await runCapture(
      { query: { from: "MNL", to: "HND", depart: "2027-02-17", return: null }, headed: false },
      {
        store,
        log: (l) => lines.push(l),
        target: {
          source: "stub",
          startUrl: () => `${base}/`,
          async run(page, _q, ctx) {
            await ctx.step("open", async () => {
              await page.goto(`${base}/`);
              await page.waitForFunction("window.done === true");
              return undefined;
            });
          },
        },
      },
    );

    expect(outcome.blocked).toBeNull();
    const paths = outcome.index.responses.map((r) => new URL(r.url).pathname);
    expect(paths).toEqual(["/", "/api/data", "/api/xhr", "/redirect", "/api/target"]);
    const redirect = outcome.index.responses[3];
    expect(redirect?.status).toBe(302);
    expect(redirect?.size).toBe(0);
    expect(redirect?.bodyError).toBeTruthy();
    expect(hits).not.toContain("/pic.png");
    expect(outcome.index.steps).toEqual([{ name: "open", ok: true, newResponses: 5 }]);

    const data = await store.get(outcome.index.responses[1]?.key ?? "");
    expect(data && startsWithRpcGuard(data)).toBe(true);
    const index = JSON.parse(
      new TextDecoder().decode((await store.get(outcome.indexKey)) ?? undefined),
    ) as CaptureIndex;
    expect(index.responseCount).toBe(5);
    expect(lines.at(-2)).toMatch(/^saved 5 responses, \d+ bytes, 1 starting with \)\]\}'/);
  });
});
