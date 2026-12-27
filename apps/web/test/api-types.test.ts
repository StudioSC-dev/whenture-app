import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { read } from "./helpers/files.ts";
import { repoRoot, webRoot } from "./helpers/paths.ts";

const bin = (name: string) => join(webRoot, "node_modules/.bin", name);
const committed = join(webRoot, "src/api/schema.gen.ts");

function tsc(project: string) {
  return spawnSync(bin("tsc"), ["--noEmit", "-p", join(webRoot, "test/fixtures", project)], {
    encoding: "utf8",
  });
}

describe("generated api types are current and type the client", () => {
  test("regenerating from openapi.json produces the committed file", () => {
    const dir = mkdtempSync(join(tmpdir(), "whenture-web-gen-"));
    try {
      const out = join(dir, "schema.gen.ts");
      execFileSync(
        bin("openapi-typescript"),
        [join(repoRoot, "packages/contracts/openapi.json"), "-o", out],
        {
          stdio: "pipe",
        },
      );
      expect(readFileSync(out, "utf8")).toBe(read(committed));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a valid month call type-checks and its success response has the generated month response type", () => {
    const result = tsc("tsconfig.valid.json");
    expect(result.stdout + result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  test("an invalid query parameter is rejected at compile time", () => {
    const result = tsc("tsconfig.invalid.json");
    expect(result.status).not.toBe(0);
    const errors = result.stdout.match(/invalid-call\.ts\(\d+,\d+\): error TS\d+/g) ?? [];
    expect(errors).toHaveLength(2);
    expect(result.stdout).toContain("steerage");
    expect(result.stdout).toContain("origin");
  });
});
