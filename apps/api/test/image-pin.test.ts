import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { apiDir, repoRoot } from "./helpers.ts";

describe("cloud image: pnpm pin", () => {
  test("the Dockerfile installs the same pnpm version as the workspace packageManager", () => {
    const dockerfile = readFileSync(join(apiDir, "Dockerfile"), "utf8");
    const pkg: unknown = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    const manager =
      typeof pkg === "object" && pkg !== null && "packageManager" in pkg
        ? pkg.packageManager
        : null;
    const workspace = typeof manager === "string" ? /^pnpm@([^+]+)/.exec(manager)?.[1] : undefined;
    const image = /^ARG PNPM_VERSION=(\S+)$/m.exec(dockerfile)?.[1];
    expect(workspace).toBeDefined();
    expect(image).toBe(workspace);
  });
});
