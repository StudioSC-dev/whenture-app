import { execFileSync } from "node:child_process";

/*
 * STU-758 AC8: `node scripts/ac8-diff-check.ts <base> <head>` checks that the diff between two
 * commits stays inside the ticket's files and leaves the CI workflow alone. Exits 1 and lists
 * every problem otherwise. The pure `checkDiff` takes the changed paths, so a test can drive it
 * with fixtures.
 */

/** Paths the diff may touch; an entry ending in `/` matches everything under it. */
export const ALLOWED_PATHS: readonly string[] = [
  "packages/db/src/queries/",
  "packages/db/src/index.ts",
  "packages/db/test/",
  "packages/db/seed/",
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
];

/** This branch needs no CI change, so any change to the workflow (a mode change too) fails. */
export const CI_FILE = ".github/workflows/ci.yml";

function allowed(path: string): boolean {
  return ALLOWED_PATHS.some((entry) =>
    entry.endsWith("/") ? path.startsWith(entry) : path === entry,
  );
}

/** Every problem with the changed paths; an empty list means the diff is within AC8. */
export function checkDiff(input: { paths: readonly string[] }): string[] {
  return input.paths.flatMap((path) => {
    if (path === CI_FILE) return [`CI workflow changed: ${path}`];
    return allowed(path) ? [] : [`path outside AC8: ${path}`];
  });
}

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" });
}

/** True when `git diff --quiet` finds a difference (exit status 1) for the range. */
function differs(range: string): boolean {
  try {
    git(["diff", "--no-relative", "--quiet", range]);
    return false;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return true;
    throw error;
  }
}

/**
 * The paths this branch changed since it left `base` (the merge base, `base...head`), so later
 * commits on `base` are not reported. Includes both sides of a rename. `git diff --name-status` prints
 * them relative to the repository root whatever the current directory is.
 */
export function readDiff(base: string, head: string): { paths: string[] } {
  // --no-relative: with `diff.relative` set, git would list only paths under the current folder.
  const range = `${base}...${head}`;
  const status = git(["diff", "--no-relative", "--name-status", "-M", range]);
  const paths = status
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => line.split("\t").slice(1));
  if (paths.length === 0 && differs(range)) {
    throw new Error(`git reports a difference for ${range} but no changed paths`);
  }
  return { paths };
}

if (import.meta.main) {
  const [base, head] = process.argv.slice(2);
  if (base === undefined || head === undefined) {
    console.error("usage: node scripts/ac8-diff-check.ts <base> <head>");
    process.exit(2);
  }
  const diff = readDiff(base, head);
  const problems = checkDiff(diff);
  if (problems.length === 0) {
    console.log(`ac8: ${diff.paths.length} changed paths, all within AC8, CI workflow unchanged`);
  } else {
    for (const problem of problems) console.log(`ac8: ${problem}`);
    console.log(`ac8: ${problems.length} problems`);
    process.exit(1);
  }
}
