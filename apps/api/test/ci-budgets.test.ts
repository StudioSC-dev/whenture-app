import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { repoRoot } from "./helpers.ts";

/** The workflow's triggers as they stand; the budgets job must not change them. */
const ON_BLOCK = `on:
  pull_request:
  workflow_dispatch:
`;

/** The lines of one job under `jobs:`, up to the next job. */
function jobBlock(workflow: string, name: string): string | undefined {
  const lines = workflow.split("\n");
  const start = lines.indexOf(`  ${name}:`);
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}\S/.test(line) || /^\S/.test(line));
  return [lines[start], ...(end === -1 ? rest : rest.slice(0, end))].join("\n");
}

it("ci-has-budgets-job", () => {
  const workflow = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");

  const onStart = workflow.indexOf("\non:\n");
  expect(onStart).toBeGreaterThan(-1);
  const afterOn = workflow.slice(onStart + 1);
  const onEnd = afterOn.search(/\n\S/);
  expect(`${afterOn.slice(0, onEnd).trimEnd()}\n`).toBe(ON_BLOCK);

  const budgets = jobBlock(workflow, "budgets");
  expect(budgets).toBeDefined();
  expect(budgets).toContain("pnpm --filter @whenture/api budgets");
  expect(budgets).not.toMatch(/^\s*if:/m);

  // CI-only limits: exactly these two overrides, nothing else.
  expect(budgets).toMatch(/^\s*BUDGET_COLD_START_MS: "450"$/m);
  expect(budgets).toMatch(/^\s*BUDGET_YEAR_HANDLER_P95_MS: "40"$/m);
  expect(budgets?.match(/^\s*BUDGET_[A-Z0-9_]+:/gm)).toHaveLength(2);

  for (const job of ["ts", "python", "images", "compose"]) {
    expect(jobBlock(workflow, job), job).toBeDefined();
  }
});
