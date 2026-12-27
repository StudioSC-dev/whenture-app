import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateCss } from "../src/css.ts";
import { packageRoot, readRepoFile } from "./canvas.ts";

interface PackageJson {
  name?: string;
  type?: string;
  scripts?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const manifest = JSON.parse(readFileSync(`${packageRoot}package.json`, "utf8")) as PackageJson;
const ci = readRepoFile(".github/workflows/ci.yml");
const readme = readRepoFile("README.md");
const rootManifest = JSON.parse(readRepoFile("package.json")) as PackageJson;

/**
 * The lines of the first table under `## Commands` in README.md. The search stops at the next
 * heading, so a table in a later section never counts; no table there gives an empty list.
 */
function commandsTableLines(text: string): string[] {
  const lines = text.split("\n");
  const heading = lines.findIndex((line) => line.trim() === "## Commands");
  if (heading < 0) return [];
  const next = lines.findIndex((line, i) => i > heading && /^#{1,6} /.test(line));
  const section = lines.slice(heading + 1, next < 0 ? lines.length : next);
  const start = section.findIndex((line) => line.startsWith("|"));
  if (start < 0) return [];
  let end = start;
  while (end < section.length && section[end]?.startsWith("|")) end++;
  return section.slice(start, end);
}

/** The tokens build row of the Commands table, if it has one. */
function tokensBuildRow(text: string): string | undefined {
  return commandsTableLines(text).find((line) =>
    line.startsWith("| `pnpm --filter @whenture/tokens build` |"),
  );
}

describe("wiring", () => {
  it("tokens_package_runs_in_workspace_checks_and_ci", () => {
    expect(manifest.name).toBe("@whenture/tokens");
    expect(manifest.type).toBe("module");
    // the workspace globs pick up packages/*, and root lint/check/test run turbo over every package
    expect(readRepoFile("pnpm-workspace.yaml")).toContain("packages/*");
    expect(manifest.scripts?.check).toBe("tsc --noEmit");
    expect(manifest.scripts?.test).toBe("vitest run");
    expect(rootManifest.scripts?.check).toBe("turbo run check");
    expect(rootManifest.scripts?.test).toBe("turbo run test");
    expect(rootManifest.scripts?.lint).toContain("turbo run lint");
    // strict TypeScript comes from the shared base
    expect(readFileSync(`${packageRoot}tsconfig.json`, "utf8")).toContain(
      "@whenture/config/tsconfig.base.json",
    );
    // the CI ts job runs lint, check and test across the workspace, and Biome at the root
    expect(ci).toContain("pnpm exec biome check .");
    expect(ci).toContain("pnpm exec turbo run lint check test");
    // the generated file is committed, so a clean checkout has it
    expect(existsSync(`${packageRoot}dist/tokens.css`)).toBe(true);
  });

  it("ci_fails_when_committed_tokens_css_is_stale", () => {
    // the same shape as the OpenAPI step: regenerate, then fail on any diff
    expect(ci).toMatch(
      /pnpm --filter @whenture\/tokens build\n\s+git diff --exit-code packages\/tokens\/dist\/tokens\.css/,
    );
    // and the committed file is what the generator writes now
    expect(readFileSync(`${packageRoot}dist/tokens.css`, "utf8")).toBe(generateCss());
    // a hand-edited file differs from the generator output, which is what `git diff` catches
    const edited = generateCss().replace("--color-ink: #141413", "--color-ink: #000000");
    expect(edited).not.toBe(generateCss());
  });

  it("readme_commands_table_lists_a_working_tokens_build_command", () => {
    const row = tokensBuildRow(readme);
    expect(row, "README.md commands table row").toBeDefined();
    expect(manifest.scripts?.build).toBe("node scripts/generate.ts");

    // run it: the build rewrites dist/tokens.css with the same bytes
    const before = readFileSync(`${packageRoot}dist/tokens.css`, "utf8");
    const run = spawnSync(process.execPath, ["scripts/generate.ts"], {
      cwd: packageRoot,
      encoding: "utf8",
    });
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(`${packageRoot}dist/tokens.css`, "utf8")).toBe(before);
  });
});

describe("the tokens build row is read from the Commands table only", () => {
  it("readme_tokens_build_row_moved_into_another_table_fails", () => {
    const row = tokensBuildRow(readme) ?? "";
    expect(row).not.toBe("");
    const without = readme
      .split("\n")
      .filter((line) => line !== row)
      .join("\n");
    const moved = `${without}\n\n## Other\n\n| Command | What it does |\n|---|---|\n${row}\n`;
    expect(tokensBuildRow(moved)).toBeUndefined();
  });

  it("readme_without_a_commands_table_does_not_read_a_later_table", () => {
    const table = commandsTableLines(readme);
    expect(table.length).toBeGreaterThan(2);
    const gone = readme
      .split("\n")
      .filter((line) => !table.includes(line))
      .join("\n");
    const later = `${gone}\n\n## Other\n\n${table.join("\n")}\n`;
    expect(commandsTableLines(later)).toEqual([]);
    expect(tokensBuildRow(later)).toBeUndefined();
  });
});
