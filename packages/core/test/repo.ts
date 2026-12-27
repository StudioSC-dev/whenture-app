import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const repoRoot = join(import.meta.dirname, "..", "..", "..");
export const coreRoot = join(import.meta.dirname, "..");

export function readRepoFile(path: string): string {
  return readFileSync(join(repoRoot, path), "utf8");
}

/** Runs git read-only in the repo root, without any GIT_* variables a hook may have set. */
export function git(args: readonly string[]): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  return execFileSync("git", args, { cwd: repoRoot, env, encoding: "utf8" });
}

function lines(output: string): string[] {
  return output.split("\n").filter((line) => line.length > 0);
}

/** The merge base with origin/main, or null when origin/main is not available (shallow clone). */
export function mergeBase(): string | null {
  try {
    return git(["merge-base", "origin/main", "HEAD"]).trim();
  } catch {
    return null;
  }
}

/** Every path this branch changes against `base`: commits, the working tree and untracked files. */
export function changedPaths(base: string): string[] {
  const tracked = lines(git(["diff", "--name-only", base]));
  const untracked = lines(git(["ls-files", "--others", "--exclude-standard"]));
  return [...new Set([...tracked, ...untracked])].sort();
}

/** Paths this branch adds against `base` (tracked or untracked). */
export function addedPaths(base: string): string[] {
  const tracked = lines(git(["diff", "--name-only", "--diff-filter=A", base]));
  const untracked = lines(git(["ls-files", "--others", "--exclude-standard"]));
  return [...new Set([...tracked, ...untracked])].sort();
}

/**
 * Line numbers in the working-tree copy of `path` that this branch adds or changes, plus the
 * line where each pure deletion happened.
 */
export function changedLines(base: string, path: string): number[] {
  const diff = git(["diff", "--unified=0", base, "--", path]);
  const out: number[] = [];
  for (const match of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count === 0) out.push(Math.max(start, 1));
    for (let line = start; line < start + count; line++) out.push(line);
  }
  return out;
}

/** The closest heading above `line` (1-based) that `isHeading` recognises, or null. */
export function enclosingHeading(
  text: string,
  line: number,
  heading: (line: string) => string | null,
): string | null {
  const all = text.split("\n");
  for (let i = Math.min(line, all.length) - 1; i >= 0; i--) {
    const found = heading(all[i] ?? "");
    if (found !== null) return found;
  }
  return null;
}
