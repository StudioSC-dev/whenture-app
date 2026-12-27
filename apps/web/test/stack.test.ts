import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { read } from "./helpers/files.ts";
import { repoRoot, webRoot } from "./helpers/paths.ts";

const pkg = JSON.parse(read(join(webRoot, "package.json"))) as {
  name: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};
const declared = { ...pkg.dependencies, ...pkg.devDependencies };

describe("web package uses the required stack and runs workspace tasks", () => {
  test("is @whenture/web with Vite, React, Router, Query, Tailwind and React Aria Components", () => {
    expect(pkg.name).toBe("@whenture/web");
    for (const name of [
      "vite",
      "react",
      "react-dom",
      "typescript",
      "@tanstack/react-router",
      "@tanstack/react-query",
      "tailwindcss",
      "@tailwindcss/vite",
      "react-aria-components",
    ]) {
      expect(declared, name).toHaveProperty([name]);
    }
  });

  test("every dependency is pinned to an exact version", () => {
    for (const [name, version] of Object.entries(declared)) {
      if (version.startsWith("workspace:")) continue;
      expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  test("React is major version 19 and Tailwind major version 4", () => {
    const requireFromWeb = createRequire(join(webRoot, "package.json"));
    const major = (name: string) =>
      (requireFromWeb(`${name}/package.json`) as { version: string }).version.split(".")[0];
    expect(major("react")).toBe("19");
    expect(major("react-dom")).toBe("19");
    expect(major("tailwindcss")).toBe("4");
  });

  // Runs the root scripts and Biome over the repository, so it gets its own timeout.
  test("the root lint, check and test scripts dry-run to task lists that include the web tasks", () => {
    // `pnpm run <script> --dry=json` runs the real script; pnpm appends the flag to the end of the
    // script text, so for lint (`biome check . && turbo run lint`) only turbo receives it and biome
    // runs as written. Biome prints before the JSON, so the JSON is read from its first line.
    for (const task of ["lint", "check", "test"]) {
      const out = execFileSync("pnpm", ["run", task, "--dry=json"], {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1", TURBO_NO_UPDATE_NOTIFIER: "1" },
      });
      const start = out.indexOf("\n{\n");
      expect(start, `${task} printed a turbo dry-run JSON document`).toBeGreaterThanOrEqual(0);
      const { tasks } = JSON.parse(out.slice(start + 1)) as { tasks: { taskId: string }[] };
      expect(
        tasks.map((t) => t.taskId),
        task,
      ).toContain(`@whenture/web#${task}`);
    }
  }, 180_000);

  test("the effective TypeScript config is strict", () => {
    const tsc = join(webRoot, "node_modules/.bin/tsc");
    const shown = execFileSync(tsc, ["--showConfig", "-p", join(webRoot, "tsconfig.json")], {
      encoding: "utf8",
    });
    const config = JSON.parse(shown) as { compilerOptions: { strict?: boolean } };
    expect(config.compilerOptions.strict).toBe(true);
  });

  test("workspace lint, check, test and build each include the web package task", () => {
    const turbo = join(repoRoot, "node_modules/.bin/turbo");
    const out = execFileSync(turbo, ["run", "lint", "check", "test", "build", "--dry=json"], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1", TURBO_NO_UPDATE_NOTIFIER: "1" },
    });
    const { tasks } = JSON.parse(out) as { tasks: { taskId: string }[] };
    const ids = tasks.map((task) => task.taskId);
    for (const task of ["lint", "check", "test", "build"]) {
      expect(ids, task).toContain(`@whenture/web#${task}`);
    }
  });
});
