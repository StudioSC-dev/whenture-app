import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createServer, preview, resolveConfig } from "vite";
import { afterAll, beforeAll, describe, expect, inject, test } from "vitest";
import { read } from "./helpers/files.ts";
import { webRoot } from "./helpers/paths.ts";

describe("dev and preview proxy api calls", () => {
  const seen: { url: string | undefined; authorization: string | undefined }[] = [];
  let upstream: ReturnType<typeof createHttpServer>;
  let target = "";

  beforeAll(async () => {
    upstream = createHttpServer((req: IncomingMessage, res) => {
      seen.push({ url: req.url, authorization: req.headers.authorization });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ from: "api" }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    target = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    process.env.WEB_API_PROXY_TARGET = target;
  });
  afterAll(async () => {
    delete process.env.WEB_API_PROXY_TARGET;
    await new Promise((resolve) => upstream.close(resolve));
  });

  test("dev and preview share one /v1 proxy to the API on localhost, with no CORS config", async () => {
    const dev = await resolveConfig({ root: webRoot, logLevel: "silent" }, "serve");
    expect(dev.server.proxy).toBeDefined();
    expect(dev.server.proxy?.["/v1"]).toMatchObject({ target });
    expect(dev.preview.proxy?.["/v1"]).toMatchObject({ target });
    expect(read(join(webRoot, "vite.config.ts"))).not.toMatch(/cors\s*:/i);
    const defaultTarget = /\?\? "(http:\/\/[^"]+)"/.exec(
      read(join(webRoot, "vite.config.ts")),
    )?.[1];
    expect(new URL(defaultTarget ?? "").hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
  });

  test("the dev server forwards /v1 to the API", async () => {
    const server = await createServer({ root: webRoot, logLevel: "silent", server: { port: 0 } });
    await server.listen();
    try {
      const base = server.resolvedUrls?.local[0] ?? "";
      const response = await fetch(`${base}v1/year?from=2027-01`, {
        headers: { Authorization: "Bearer t" },
      });
      expect(await response.json()).toEqual({ from: "api" });
      expect(seen.at(-1)).toEqual({ url: "/v1/year?from=2027-01", authorization: "Bearer t" });
    } finally {
      await server.close();
    }
  });

  test("vite preview forwards /v1 to the API", async () => {
    const server = await preview({
      root: webRoot,
      logLevel: "silent",
      build: { outDir: inject("buildDir") },
      preview: { port: 0 },
    });
    try {
      const base = server.resolvedUrls?.local[0] ?? "";
      const response = await fetch(`${base}v1/destinations/x/month?month=2027-02`);
      expect(await response.json()).toEqual({ from: "api" });
      expect(seen.at(-1)?.url).toBe("/v1/destinations/x/month?month=2027-02");
    } finally {
      await new Promise((resolve) => server.httpServer.close(resolve));
    }
  });
});
