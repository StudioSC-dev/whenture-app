import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkDiff, readDiff } from "../scripts/ac8-diff-check.ts";

it("diff stays within the AC8 paths and change limits", () => {
  const allowed = checkDiff({
    paths: [
      "packages/db/src/queries/trip.ts",
      "packages/db/src/index.ts",
      "packages/db/test/trip-queries.test.ts",
      "packages/db/seed/perf.sql",
      "apps/api/scripts/budgets.ts",
      "apps/api/scripts/budget-checks.ts",
      "apps/api/scripts/trip-budgets.ts",
      "apps/api/scripts/ac8-diff-check.ts",
      "apps/api/test/budgets.test.ts",
      "apps/api/test/trip-budgets.test.ts",
      "apps/api/test/trip-budgets-db.test.ts",
      "apps/api/test/trip-budgets-fixtures.ts",
      "apps/api/test/fake-budgets-entry.ts",
      "apps/api/test/ac8-diff-check.test.ts",
      "docs/reference/perf-queries.sql",
      "docs/whenture-code-stack.md",
    ],
  });
  expect(allowed).toEqual([]);

  const disallowed = checkDiff({
    paths: [
      "packages/db/src/schema.ts",
      "packages/db/migrations/0002_x.sql",
      "apps/api/src/app.ts",
      "apps/api/scripts/openapi.ts",
      "apps/api/test/app.test.ts",
      "docs/whenture-data-model.md",
      ".github/workflows/ci.yml",
      "packages/db/src/queries/trip.ts",
    ],
  });
  expect(disallowed).toEqual([
    "path outside AC8: packages/db/src/schema.ts",
    "path outside AC8: packages/db/migrations/0002_x.sql",
    "path outside AC8: apps/api/src/app.ts",
    "path outside AC8: apps/api/scripts/openapi.ts",
    "path outside AC8: apps/api/test/app.test.ts",
    "path outside AC8: docs/whenture-data-model.md",
    "CI workflow changed: .github/workflows/ci.yml",
  ]);
});

it("ac8 checker reads a real git diff from the root and from apps/api", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac8-"));
  const cwd = process.cwd();
  try {
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
        { encoding: "utf8" },
      );
    git("init", "-q");
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    mkdirSync(join(dir, "apps", "api", "src"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "env:\n  A: b\n");
    writeFileSync(join(dir, "apps", "api", "src", "app.ts"), "export {};\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    // Head changes the app file and the workflow's content.
    writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "env:\n  A: c\n");
    writeFileSync(join(dir, "apps", "api", "src", "app.ts"), "export const a = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "content");
    // A later commit changes only the workflow's file mode.
    git("update-index", "--chmod=+x", ".github/workflows/ci.yml");
    git("commit", "-q", "-m", "mode");

    for (const where of [dir, join(dir, "apps", "api")]) {
      process.chdir(where);
      const content = readDiff("HEAD~2", "HEAD~1");
      expect(content.paths.sort()).toEqual([".github/workflows/ci.yml", "apps/api/src/app.ts"]);
      expect(checkDiff(content)).toEqual([
        "CI workflow changed: .github/workflows/ci.yml",
        "path outside AC8: apps/api/src/app.ts",
      ]);
      const modeOnly = readDiff("HEAD~1", "HEAD");
      expect(modeOnly.paths).toEqual([".github/workflows/ci.yml"]);
      expect(checkDiff(modeOnly)).toEqual(["CI workflow changed: .github/workflows/ci.yml"]);
    }
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

it("ac8 checker ignores files that only the base branch changed", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac8-"));
  const cwd = process.cwd();
  try {
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
        { encoding: "utf8" },
      );
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "whenture-code-stack.md"), "x\n");
    git("add", ".");
    git("commit", "-q", "-m", "feature work");
    git("checkout", "-q", "main");
    writeFileSync(join(dir, "other.txt"), "main moved\n");
    git("add", ".");
    git("commit", "-q", "-m", "main moves ahead");
    process.chdir(dir);
    const diff = readDiff("main", "feature");
    expect(diff.paths).toEqual(["docs/whenture-code-stack.md"]);
    expect(checkDiff(diff)).toEqual([]);
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

it("ac8 checker lists every path when diff.relative is set", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac8-"));
  const cwd = process.cwd();
  try {
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
        { encoding: "utf8" },
      );
    git("init", "-q", "-b", "main");
    git("config", "diff.relative", "true");
    mkdirSync(join(dir, "apps", "scraper"), { recursive: true });
    writeFileSync(join(dir, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    mkdirSync(join(dir, "apps", "api", "src"), { recursive: true });
    writeFileSync(join(dir, "apps", "api", "src", "app.ts"), "export {};\n");
    git("add", ".");
    git("commit", "-q", "-m", "feature");
    // From a folder the change is not under, a relative diff would show nothing at all.
    process.chdir(join(dir, "apps", "scraper"));
    const diff = readDiff("main", "feature");
    expect(diff.paths).toEqual(["apps/api/src/app.ts"]);
    expect(checkDiff(diff)).toEqual(["path outside AC8: apps/api/src/app.ts"]);
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});
