import { readFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { generateOpenApi, openapiPath } from "../scripts/openapi.ts";
import { repoRoot, run } from "./helpers.ts";

const committed = () => readFileSync(openapiPath, "utf8");

/** The comparison the CI check performs: the committed text must equal a fresh generation. */
function isCurrent(committedText: string, generatedText: string): boolean {
  return committedText === generatedText;
}

interface Operation {
  parameters?: { name: string; in: string }[];
  responses: Record<string, unknown>;
  security?: Record<string, string[]>[];
}
interface Doc {
  openapi: string;
  paths: Record<string, { get: Operation }>;
  components: {
    schemas: Record<string, unknown>;
    securitySchemes: Record<string, { type: string; scheme?: string }>;
  };
}

describe("openapi.json", () => {
  it("openapi-document-shape", () => {
    const doc = JSON.parse(committed()) as Doc;
    expect(doc.openapi).toMatch(/^3\.1\./);

    const year = doc.paths["/v1/year"]?.get;
    const month = doc.paths["/v1/destinations/{destinationId}/month"]?.get;
    if (!year || !month) throw new Error("a /v1 path is missing");

    const names = (op: Operation) => (op.parameters ?? []).map((p) => p.name);
    expect(names(year)).toEqual(expect.arrayContaining(["from", "local"]));
    expect(names(month)).toEqual(
      expect.arrayContaining(["destinationId", "month", "cabin", "origin"]),
    );

    const common = ["200", "304", "400", "401", "403"];
    expect(Object.keys(year.responses).sort()).toEqual(common);
    expect(Object.keys(month.responses).sort()).toEqual([...common, "404"]);

    expect(doc.components.schemas).toHaveProperty("Problem");
    expect(doc.components.schemas).toHaveProperty("YearResponse");
    expect(doc.components.schemas).toHaveProperty("MonthResponse");

    const bearer = Object.entries(doc.components.securitySchemes).find(
      ([, scheme]) => scheme.type === "http" && scheme.scheme === "bearer",
    );
    if (!bearer) throw new Error("no bearer security scheme");
    for (const op of [year, month]) {
      expect(op.security).toEqual([{ [bearer[0]]: [] }]);
    }
  });

  it("openapi-regeneration-clean", () => {
    const first = generateOpenApi();
    const second = generateOpenApi();
    expect(second).toBe(first);
    expect(isCurrent(committed(), first)).toBe(true);
  });

  it("ci-runs-openapi-check", () => {
    const ci = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");
    const tsJob = ci.split(/^ {2}ts:\n/m)[1]?.split(/^ {2}[a-z][\w-]*:\n/m)[0] ?? "";
    expect(tsJob).not.toBe("");
    const generate = tsJob.indexOf("pnpm --filter @whenture/api openapi");
    const check = tsJob.indexOf("git diff --exit-code packages/contracts/openapi.json");
    expect(generate).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(generate);
  });

  it("openapi-stale-detected", () => {
    const generated = generateOpenApi();
    const stale = committed().replace('"Whenture API"', '"Whenture API (old)"');
    expect(stale).not.toBe(committed());
    expect(isCurrent(stale, generated)).toBe(false);
  });

  it("openapi-biome-clean", () => {
    const result = run("pnpm", ["exec", "biome", "check", "packages/contracts/openapi.json"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it("openapi-script-offline", () => {
    // The generator's db fake throws on any use, so a successful run proves no query was made.
    const listen = vi.spyOn(net.Server.prototype, "listen");
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    try {
      expect(() => generateOpenApi()).not.toThrow();
      expect(listen).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      listen.mockRestore();
      connect.mockRestore();
    }
  });
});
