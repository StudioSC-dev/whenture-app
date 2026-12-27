import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { read } from "./helpers/files.ts";
import { repoRoot, webRoot } from "./helpers/paths.ts";
import { composeJobProblems, webJobProblems } from "./helpers/web-job-guard.ts";

type Step = {
  name?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  uses?: string;
  with?: Record<string, unknown>;
  "continue-on-error"?: boolean;
  "working-directory"?: string;
};
type Job = {
  env?: Record<string, string>;
  strategy?: { matrix?: Record<string, unknown> };
  defaults?: { run?: { "working-directory"?: string } };
  steps: Step[];
} & Record<string, unknown>;

const workflowText = read(join(repoRoot, ".github/workflows/ci.yml"));
const workflow = parse(workflowText) as {
  env?: Record<string, string>;
  jobs: Record<string, Job>;
};
const web = workflow.jobs.web as Job;
const steps = web?.steps ?? [];

/** Index of the single step whose run has a line equal to `command`. */
function indexOfCommand(command: string): number {
  const found = steps
    .map((step, i) => ({ step, i }))
    .filter(({ step }) => (step.run ?? "").split("\n").some((line) => line.trim() === command));
  expect(found, command).toHaveLength(1);
  return found[0]?.i ?? -1;
}

/** The nine check names GitHub reports, one per job and one per matrix entry of `images`. */
const CHECK_NAMES = [
  "ts",
  "web",
  "budgets",
  "python",
  "images (scraper)",
  "images (analytics)",
  "images (api)",
  "compose",
  "contract",
];

/**
 * The check names a workflow's jobs produce, the way GitHub shows them: the job's `name` when it
 * has one, otherwise its id. A matrix job gives one check per value: GitHub puts the value in
 * place of a `${{ matrix.<axis> }}` in the name, or adds ` (<value>)` when the name has none.
 * Only a single-axis matrix of plain values is accepted, since that is all ci.yml needs.
 */
function checkNames(jobs: Record<string, Job>): string[] {
  return Object.entries(jobs).flatMap(([id, job]) => {
    const shown = job.name === undefined ? id : String(job.name);
    const matrix = job.strategy?.matrix;
    if (matrix === undefined) return [shown];
    const axes = Object.entries(matrix);
    const [axis, values] = axes[0] ?? [];
    if (axes.length !== 1 || !Array.isArray(values) || values.some((v) => typeof v === "object"))
      throw new Error(`${id}: the matrix must be one axis of plain values`);
    const expression = new RegExp(`\\$\\{\\{\\s*matrix\\.${axis}\\s*\\}\\}`, "g");
    const usesAxis = shown.match(expression) !== null;
    return values.map((value) =>
      usesAxis ? shown.replace(expression, String(value)) : `${shown} (${String(value)})`,
    );
  });
}

/** Playwright runs with the bearer passed through this one process's environment only. */
const E2E_COMMAND = 'E2E_BEARER="$token" pnpm --filter @whenture/web test:e2e';

function envOf(step: Step | undefined): Record<string, string> {
  return { ...(web.env ?? {}), ...(step?.env ?? {}) };
}

/** Whether one shell command, run from `dir`, lints, type-checks or tests the web app. */
function commandTestsWeb(command: string, dir: string): boolean {
  const selectors = [...command.matchAll(/(?:--filter|-F|--dir|-C)(?:\s+|=)['"]?([^\s'"]+)/g)].map(
    (m) => m[1] ?? "",
  );
  const isWeb = (selector: string) => /@whenture\/web(?![\w-])|apps\/web|\*/.test(selector);
  const excludesWeb = selectors.some((s) => s.startsWith("!") && isWeb(s));
  const picked = selectors.filter((s) => !s.startsWith("!"));
  // With no package picked, the root and apps/web both reach the web app.
  const reachesWeb =
    picked.length > 0 ? picked.some(isWeb) : !excludesWeb && /^(\.|apps\/web\/?)$/.test(dir);
  if (/\bturbo\b/.test(command)) {
    // A pick can reach the web app by name, by wildcard, or through a graph or git range form.
    const picksWeb = picked.length === 0 || picked.some((s) => isWeb(s) || /\.\.\.|\[/.test(s));
    return /(?<![\w:@/=!-])(lint|check|test)(?![\w:-])/.test(command) && !excludesWeb && picksWeb;
  }
  if (/\bvitest\b/.test(command)) return reachesWeb || command.includes("apps/web");
  const script =
    /\bpnpm\s+(?:(?:--filter|-F|--dir|-C)(?:\s+|=)\S+\s+|-\S+\s+)*(?:run\s+)?(lint|check|test|e2e:cloud)(?![\w:-])/;
  if (script.test(command)) return reachesWeb;
  // A binary run inside the web package, such as tsc or biome.
  const inWeb = picked.length > 0 ? picked.some(isWeb) : /^apps\/web\/?$/.test(dir);
  return /\bpnpm\b.*\bexec\s+(tsc|biome)\b/.test(command) && inWeb;
}

/** Whether any command of a step lints, type-checks or tests the web app, following `cd`. */
function stepTestsWeb(step: Step, job: Job): boolean {
  let dir = step["working-directory"] ?? job.defaults?.run?.["working-directory"] ?? ".";
  const commands = (step.run ?? "").replace(/\\\n/g, " ").split(/\n|&&|\|\||;|\|/);
  return commands.some((command) => {
    const cd = /^\s*\(?\s*cd\s+['"]?(?:\.\/)?([^\s'"]+)/.exec(command);
    if (cd) dir = cd[1] ?? dir;
    return commandTestsWeb(command.trim(), dir.replace(/^\.\//, ""));
  });
}

/** The package names behind every glob in pnpm-workspace.yaml. */
function workspacePackageNames(): string[] {
  const { packages } = parse(read(join(repoRoot, "pnpm-workspace.yaml"))) as { packages: string[] };
  return packages.flatMap((glob) => {
    expect(glob).toMatch(/^[\w-]+\/\*$/);
    const parent = join(repoRoot, glob.slice(0, -2));
    return readdirSync(parent, { withFileTypes: true }).flatMap((entry) => {
      const dir = join(parent, entry.name);
      if (!entry.isDirectory() || !readdirSync(dir).includes("package.json")) return [];
      return [(JSON.parse(read(join(dir, "package.json"))) as { name: string }).name];
    });
  });
}

describe("ci triggers", () => {
  test("the workflow runs on pull requests and when started by hand, with no filter or input", () => {
    const { on } = parse(workflowText) as { on: unknown };
    expect(on).toEqual({ pull_request: null, workflow_dispatch: null });
  });
});

describe("ci web job builds and runs the end to end suite", () => {
  test("the workflow has a job named web", () => {
    expect(web).toBeDefined();
  });

  test("lint, type-check, unit tests and the build run in that order before Playwright", () => {
    const order = [
      indexOfCommand("pnpm --filter @whenture/web lint"),
      indexOfCommand("pnpm --filter @whenture/web check"),
      indexOfCommand("pnpm --filter @whenture/web test"),
      indexOfCommand("pnpm --filter @whenture/web build"),
      indexOfCommand(E2E_COMMAND),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(new Set(order).size).toBe(order.length);
  });

  test("those steps are required: no condition, no continue-on-error, no swallowed failure", () => {
    for (const command of [
      "pnpm --filter @whenture/web lint",
      "pnpm --filter @whenture/web check",
      "pnpm --filter @whenture/web test",
      "pnpm --filter @whenture/web build",
      E2E_COMMAND,
    ]) {
      const step = steps[indexOfCommand(command)];
      expect(step?.if, command).toBeUndefined();
      expect(step?.["continue-on-error"], command).toBeUndefined();
      expect(step?.run, command).not.toMatch(/\|\|/);
    }
  });

  test("Playwright runs in headless Chromium against vite preview", () => {
    expect(steps.some((s) => /playwright install .*chromium/.test(s.run ?? ""))).toBe(true);
    expect(
      indexOfCommand(
        "pnpm --filter @whenture/web exec playwright install --with-deps --only-shell chromium",
      ),
    ).toBeLessThan(indexOfCommand(E2E_COMMAND));
    const config = read(join(webRoot, "playwright.config.ts"));
    expect(config).toContain("vite preview");
    expect(config).not.toMatch(/headless\s*:\s*false|--headed/);
    expect(config).toContain("Desktop Chrome");
  });

  test("Postgres 18 is provisioned, then db:migrate, db:roles, db:seed, db:seed-mock run in that order", () => {
    const postgres = steps.findIndex((s) => /\bpostgres:18\b/.test(s.run ?? ""));
    expect(postgres).toBeGreaterThanOrEqual(0);
    const order = [
      postgres,
      indexOfCommand("pnpm db:migrate"),
      indexOfCommand("pnpm db:roles"),
      indexOfCommand("pnpm db:seed"),
      indexOfCommand("pnpm db:seed-mock"),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(new Set(order).size).toBe(order.length);
  });

  test("the owner connection is a generated loopback URL that db:seed-mock and db:dev-api use as is", () => {
    const provision = steps.find((s) => /OWNER_DATABASE_URL=/.test(s.run ?? ""));
    expect(provision?.run).toMatch(
      /owner_url="postgres:\/\/whenture_owner:\$\{owner_password\}@127\.0\.0\.1:5432\//,
    );
    expect(provision?.run).toMatch(/owner_password=\$\(openssl rand/);
    expect(provision?.run).toMatch(/-p 127\.0\.0\.1:5432:5432/);
    for (const command of ["pnpm db:seed-mock", 'pnpm db:dev-api --subject "$WEB_E2E_SUBJECT"']) {
      const step = steps[indexOfCommand(command)];
      expect(envOf(step), command).not.toHaveProperty("OWNER_DATABASE_URL");
    }
    expect(web.env ?? {}).not.toHaveProperty("OWNER_DATABASE_URL");
  });

  test("dev setup commands run with WHENTURE_ENV=dev", () => {
    for (const command of [
      "pnpm db:migrate",
      "pnpm db:roles",
      "pnpm db:seed",
      "pnpm db:seed-mock",
      'pnpm db:dev-api --subject "$WEB_E2E_SUBJECT"',
      "pnpm --filter @whenture/api dev:keys",
    ]) {
      expect(envOf(steps[indexOfCommand(command)]).WHENTURE_ENV, command).toBe("dev");
    }
    const mint = steps.find((s) => (s.run ?? "").includes("dev:token"));
    expect(envOf(mint).WHENTURE_ENV).toBe("dev");
  });

  test("the job generates the issuer keys and the API password, and the API connects as api_dev", () => {
    expect(indexOfCommand("pnpm --filter @whenture/api dev:keys")).toBeLessThan(
      steps.findIndex((s) => (s.run ?? "").includes("apps/api/dist/main.js")),
    );
    const provision = steps.find((s) => /API_DEV_PASSWORD=/.test(s.run ?? ""));
    expect(provision?.run).toMatch(/api_password=\$\(openssl rand/);
    expect(provision?.run).toMatch(/echo "API_DEV_PASSWORD=\$\{api_password\}" >> "\$GITHUB_ENV"/);
    const start = steps.find((s) => (s.run ?? "").includes("apps/api/dist/main.js"));
    expect(start?.run).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: this is shell syntax in the workflow
      'API_DATABASE_URL="postgres://api_dev:${API_DEV_PASSWORD}@127.0.0.1:5432/whenture"',
    );
    expect(start?.run).toContain('OIDC_JWKS_FILE="$PWD/apps/api/.dev/jwks.json"');
    expect(indexOfCommand('pnpm db:dev-api --subject "$WEB_E2E_SUBJECT"')).toBeLessThan(
      steps.indexOf(start as Step),
    );
  });

  test("provisioning and bearer minting use the same effective subject", () => {
    expect(web.env?.WEB_E2E_SUBJECT).toBeTruthy();
    for (const step of steps) {
      expect(step.env ?? {}, step.name).not.toHaveProperty("WEB_E2E_SUBJECT");
      expect(step.run ?? "", step.name).not.toMatch(/WEB_E2E_SUBJECT=/);
    }
    const mint = steps.find((s) => (s.run ?? "").includes("dev:token"));
    expect(mint?.run).toContain('--sub "$WEB_E2E_SUBJECT"');
    expect(indexOfCommand('pnpm db:dev-api --subject "$WEB_E2E_SUBJECT"')).toBeGreaterThan(0);
    expect(steps.indexOf(mint as Step)).toBeLessThanOrEqual(indexOfCommand(E2E_COMMAND));
  });

  test("the web job has no job-level continue-on-error", () => {
    expect(web["continue-on-error"]).toBeUndefined();
  });

  test("the bearer is minted and used in one step and never written to GITHUB_ENV or an artifact", () => {
    const mint = steps.find((s) => (s.run ?? "").includes("dev:token"));
    expect(mint?.run).toContain(E2E_COMMAND);
    for (const step of steps) {
      const writesEnv = (step.run ?? "").split("\n").filter((line) => line.includes("GITHUB_ENV"));
      for (const line of writesEnv) expect(line, step.name).not.toMatch(/token|BEARER/i);
      expect(step.uses ?? "", step.name).not.toMatch(/upload-artifact/);
    }
    expect(JSON.stringify(web)).not.toMatch(/E2E_BEARER=\$\{?token\}?"? >>/);
  });

  test("Postgres readiness is an authenticated SELECT 1 over TCP on 127.0.0.1, not a socket probe", () => {
    const start = steps.find((s) => /\bpostgres:18\b/.test(s.run ?? ""));
    expect(start?.run).not.toContain("pg_isready");
    expect(start?.run).toContain(
      `owner_url="postgres://whenture_owner:\${owner_password}@127.0.0.1:5432/whenture"`,
    );
    expect(start?.run).toMatch(/psql "\$owner_url" -tAc 'SELECT 1'/);
    expect(start?.run).toContain(`echo "OWNER_DATABASE_URL=\${owner_url}" >> "$GITHUB_ENV"`);
  });

  test("web guard by hand: the web job and its steps cannot be skipped on a pull request or a manual run", () => {
    expect(webJobProblems(parse(workflowText))).toEqual([]);
    type Loose = { on: unknown; jobs: { web: { if?: string; steps: Step[] } } };
    const mutate = (change: (w: Loose) => void) => {
      const copy = parse(workflowText) as Loose;
      change(copy);
      return webJobProblems(copy);
    };
    const unit = (w: Loose) => {
      const found = w.jobs.web.steps.find((s) => s.run === "pnpm --filter @whenture/web test");
      if (!found) throw new Error("no unit test step");
      return found;
    };
    expect(
      mutate((w) => {
        w.jobs.web.if = "github.event_name == 'pull_request'";
      }),
    ).not.toEqual([]);
    expect(
      mutate((w) => {
        unit(w).if = "github.event_name == 'pull_request'";
      }),
    ).not.toEqual([]);
    expect(
      mutate((w) => {
        unit(w)["continue-on-error"] = true;
      }),
    ).not.toEqual([]);
    expect(
      mutate((w) => {
        w.jobs.web.steps = w.jobs.web.steps.filter(
          (s) => s.run !== "pnpm --filter @whenture/web test",
        );
      }),
    ).toContain("expected exactly one web unit test step");
    expect(
      mutate((w) => {
        w.on = { push: { branches: ["main"] }, workflow_dispatch: null };
      }),
    ).toContain("the workflow does not trigger on pull_request");
    // Without workflow_dispatch there is no manual run.
    expect(
      mutate((w) => {
        w.on = { pull_request: null };
      }),
    ).toContain("the workflow does not trigger on workflow_dispatch");
    // No pull_request trigger at all: workflow_dispatch stays, so only the pull request check can fail.
    expect(
      mutate((w) => {
        w.on = { workflow_dispatch: null };
      }),
    ).toContain("the workflow does not trigger on pull_request");
    // A pull_request trigger filtered to closed only never runs on opened or pushed commits.
    expect(
      mutate((w) => {
        w.on = { pull_request: { types: ["closed"] }, workflow_dispatch: null };
      }),
    ).toContain("the workflow does not trigger on pull_request");
    expect(
      mutate((w) => {
        w.on = { pull_request: { types: ["opened", "synchronize"] }, workflow_dispatch: null };
      }),
    ).toEqual([]);
  });

  test("web job rejects a restored WEB_DIFF_GUARD or merge-base step", () => {
    type Loose = { env?: Record<string, string>; jobs: { web: Job } };
    const mutate = (change: (w: Loose) => void) => {
      const copy = parse(workflowText) as Loose;
      change(copy);
      return webJobProblems(copy);
    };
    const unit = (w: Loose) => {
      const found = w.jobs.web.steps.find((s) => s.run === "pnpm --filter @whenture/web test");
      if (!found) throw new Error("no unit test step");
      return found;
    };
    for (const value of ["1", "", `\${{ github.event_name == 'pull_request' && '1' || '' }}`]) {
      expect(
        mutate((w) => {
          unit(w).env = { WEB_DIFF_GUARD: value };
        }),
        value,
      ).toContain("WEB_DIFF_GUARD is back");
    }
    expect(
      mutate((w) => {
        w.jobs.web.env = { ...w.jobs.web.env, WEB_DIFF_GUARD: "1" };
      }),
    ).toContain("WEB_DIFF_GUARD is back");
    expect(
      mutate((w) => {
        w.env = { WEB_DIFF_GUARD: "1" };
      }),
    ).toContain("WEB_DIFF_GUARD is back");
    expect(
      mutate((w) => {
        w.jobs.web.steps.splice(3, 0, {
          name: "Merge base",
          run: 'base=$(git merge-base "origin/$BASE_REF" "$HEAD_SHA")',
        });
      }),
    ).toContain("a merge base step is back");
    expect(workflowText).not.toContain("WEB_DIFF_GUARD");
    expect(workflowText).not.toMatch(/git\s+merge-base/);
  });

  test("the job requires no configured CI secret or variable and holds no expression", () => {
    const jobText = JSON.stringify(web);
    expect(jobText).not.toMatch(/secrets\./);
    expect(jobText).not.toMatch(/vars\./);
    expect(jobText).not.toMatch(/\$\{\{/);
  });

  test("the web job runs on the literal ubuntu-latest runner", () => {
    expect(web["runs-on"]).toBe("ubuntu-latest");
  });
});

describe("ci runs on GitHub-hosted runners with the nine named checks", () => {
  test("every job runs on the literal ubuntu-latest runner", () => {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      expect(job["runs-on"], name).toBe("ubuntu-latest");
    }
    expect(workflowText).not.toMatch(/vars\./);
    expect(workflowText).not.toMatch(/self-hosted/);
  });

  test("the checks are exactly the nine names", () => {
    expect(checkNames(workflow.jobs).sort()).toEqual([...CHECK_NAMES].sort());
  });

  test("a job given a name of its own changes its check name and fails", () => {
    const renamed = { ...workflow.jobs, web: { ...web, name: "renamed" } };
    expect(checkNames(renamed)).toContain("renamed");
    expect(checkNames(renamed).sort()).not.toEqual([...CHECK_NAMES].sort());
    const images = workflow.jobs.images as Job;
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression, not a template
    const name = "build ${{ matrix.app }}";
    const named = { ...workflow.jobs, images: { ...images, name } };
    expect(checkNames(named)).toContain("build api");
    expect(checkNames(named).sort()).not.toEqual([...CHECK_NAMES].sort());
    // A name equal to the id shows the same checks.
    const same = { ...workflow.jobs, web: { ...web, name: "web" } };
    expect(checkNames(same).sort()).toEqual([...CHECK_NAMES].sort());
  });

  test("an images matrix with a second axis is rejected", () => {
    const images = workflow.jobs.images as Job;
    const matrix = { ...(images.strategy?.matrix ?? {}), arch: ["amd64", "arm64"] };
    const twoAxes = { ...workflow.jobs, images: { ...images, strategy: { matrix } } };
    expect(() => checkNames(twoAxes)).toThrow("one axis of plain values");
  });

  test("compose validates dev.yml only", () => {
    const compose = workflow.jobs.compose;
    expect(composeJobProblems(compose)).toEqual([]);
    const variant = (steps: Step[]) => composeJobProblems({ steps });
    const checkout = { uses: "actions/checkout@v4" };
    const dev = {
      name: "Check the dev file",
      run: "docker compose -f infra/compose/dev.yml config --quiet",
    };
    // Omits validation.
    expect(variant([checkout])).not.toEqual([]);
    expect(variant([checkout, { name: "Check", run: "echo skipped" }])).not.toEqual([]);
    // Uses another file.
    expect(
      variant([checkout, { run: "docker compose -f infra/compose/other.yml config --quiet" }]),
    ).not.toEqual([]);
    expect(
      variant([checkout, { run: "docker compose -f infra/compose/dev.yml up -d" }]),
    ).not.toEqual([]);
    // Adds a second compose file.
    expect(
      variant([
        checkout,
        dev,
        { run: "cp .env.example .env\ndocker compose -f other.yml config --quiet" },
      ]),
    ).not.toEqual([]);
    expect(variant([checkout, dev, dev])).not.toEqual([]);
    expect(variant([checkout, dev])).toEqual([]);
  });
});

describe("generated api types are current and type the client", () => {
  test("the ts job regenerates the client types and fails if the committed file changes", () => {
    const ts = workflow.jobs.ts as Job;
    const steps = ts.steps.filter((s) => s.run?.includes("gen:api"));
    expect(steps).toHaveLength(1);
    const step = steps[0] as Step;
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    // After checkout, dependency install and the OpenAPI regeneration, in that job.
    const at = ts.steps.indexOf(step);
    const first = (match: (s: Step) => boolean) => ts.steps.findIndex(match);
    const checkout = first((s) => String(s.uses ?? "").startsWith("actions/checkout"));
    const install = first((s) => (s.run ?? "").includes("pnpm install"));
    const openapi = first((s) => (s.run ?? "").includes("@whenture/api openapi"));
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(checkout).toBeLessThan(at);
    expect(install).toBeGreaterThan(checkout);
    expect(install).toBeLessThan(at);
    expect(openapi).toBeGreaterThan(install);
    expect(openapi).toBeLessThan(at);
    expect(
      (step.run ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ).toEqual([
      "pnpm --filter @whenture/web gen:api",
      "git diff --exit-code apps/web/src/api/schema.gen.ts",
    ]);
  });
});

describe("the web app is tested once, in the web job", () => {
  test("the ts job runs lint, check and test under turbo for every package except the web app", () => {
    const ts = workflow.jobs.ts as Job;
    const turbo = ts.steps.filter((s) => /\bturbo\b/.test(s.run ?? ""));
    expect(turbo).toHaveLength(1);
    const step = turbo[0] as Step;
    expect(step.run).toBe(
      "pnpm exec turbo run lint check test --concurrency=1 --filter='!@whenture/web'",
    );
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    expect(ts.steps.filter((s) => s !== step && stepTestsWeb(s, ts))).toEqual([]);

    const names = workspacePackageNames();
    const webPackage = JSON.parse(read(join(webRoot, "package.json"))) as { name: string };
    expect(webPackage.name).toBe("@whenture/web");
    expect(names).toContain(webPackage.name);
    const filters = [...(step.run ?? "").matchAll(/(?:--filter|-F)(?:\s+|=)(\S+)/g)];
    expect(filters.map((m) => m[1])).toEqual([`'!${webPackage.name}'`]);
  });

  test("the web app's lint, check and test run in the web job and nowhere else", () => {
    for (const run of [
      "pnpm --filter @whenture/web test",
      "pnpm -F @whenture/web lint",
      "pnpm test",
      "pnpm exec turbo run check",
      "pnpm exec turbo run test --filter=...@whenture/contracts",
      "pnpm --filter @whenture/web e2e:cloud",
      "cd apps/web && pnpm exec vitest run",
    ])
      expect(stepTestsWeb({ run }, { steps: [] }), run).toBe(true);
    expect(
      stepTestsWeb({ run: "pnpm check", "working-directory": "apps/web" }, { steps: [] }),
    ).toBe(true);
    for (const run of [
      "pnpm --filter @whenture/scraper test",
      "pnpm --filter @whenture/web test:e2e",
      "pnpm --filter @whenture/web gen:api",
      "pnpm --filter @whenture/web build",
      "pnpm exec biome check .",
      "pnpm exec turbo run test --filter=@whenture/api",
    ])
      expect(stepTestsWeb({ run }, { steps: [] }), run).toBe(false);
    for (const run of ["pnpm exec tsc --noEmit", "pnpm exec biome check ."])
      expect(stepTestsWeb({ run, "working-directory": "apps/api" }, { steps: [] }), run).toBe(
        false,
      );

    const found = Object.entries(workflow.jobs).flatMap(([name, job]) =>
      (job.steps ?? []).filter((s) => stepTestsWeb(s, job)).map((s) => `${name}: ${s.run}`),
    );
    expect(found).toEqual([
      "web: pnpm --filter @whenture/web lint",
      "web: pnpm --filter @whenture/web check",
      "web: pnpm --filter @whenture/web test",
    ]);
  });
});

describe("web test hashes follow the files its tests read", () => {
  const turbo = JSON.parse(read(join(webRoot, "turbo.json"))) as {
    extends: string[];
    tasks: { test: { inputs: string[] } };
  };

  test("apps/web/turbo.json extends the root config and adds the root files its tests read to the test inputs", () => {
    expect(turbo.extends).toEqual(["//"]);
    expect(turbo.tasks.test.inputs).toEqual(
      expect.arrayContaining([
        "$TURBO_DEFAULT$",
        "$TURBO_ROOT$/package.json",
        "$TURBO_ROOT$/README.md",
        "$TURBO_ROOT$/.github/workflows/ci.yml",
        "$TURBO_ROOT$/packages/contracts/openapi.json",
      ]),
    );
  });
});
