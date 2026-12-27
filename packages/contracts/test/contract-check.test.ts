import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// Each case spawns git, pnpm and oasdiff; give them room when the whole workspace tests in parallel.
vi.setConfig({ testTimeout: 60_000 });

const repoRoot = join(import.meta.dirname, "..", "..", "..");
const scriptPath = join(repoRoot, "scripts", "contract-check.sh");
const workflowPath = join(repoRoot, ".github", "workflows", "ci.yml");
const fixtureDir = join(import.meta.dirname, "fixtures", "contract");
const contractPath = "packages/contracts/openapi.json";

const scriptText = readFileSync(scriptPath, "utf8");
const workflowText = readFileSync(workflowPath, "utf8");
const pin = /^OASDIFF_VERSION="([^"]+)"$/m.exec(scriptText)?.[1] ?? "";

const scratch = mkdtempSync(join(tmpdir(), "contract-check-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Environment for child processes: no inherited git variables, so a hook or rebase cannot leak in. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_") && key !== "OASDIFF_BIN") env[key] = value;
  }
  return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...extra };
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(cwd: string, command: string, args: string[], env: Record<string, string> = {}): Run {
  const result = spawnSync(command, args, { cwd, env: cleanEnv(env), encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function git(cwd: string, ...args: string[]): string {
  const result = run(cwd, "git", [
    "-c",
    "commit.gpgsign=false",
    "-c",
    "user.name=contract test",
    "-c",
    "user.email=contract-test@example.invalid",
    ...args,
  ]);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// Pinned executable: where it should be, and what the tests do when it is not there.

const pinnedBin =
  process.env.OASDIFF_BIN ?? join(homedir(), ".cache", "whenture", "oasdiff", pin, "oasdiff");

type Availability = { mode: "run" } | { mode: "skip" | "fail"; message: string };

/** Decides whether the oasdiff-backed tests run, skip with a message, or fail (when required). */
function availability(
  required: boolean,
  bin: string,
  version: string | undefined,
  expected: string,
): Availability {
  if (version === `oasdiff version ${expected}`) return { mode: "run" };
  const why =
    version === undefined
      ? `pinned oasdiff ${expected} not found at ${bin}`
      : `oasdiff at ${bin} reports "${version}", expected "oasdiff version ${expected}"`;
  return required
    ? { mode: "fail", message: `${why}; CI must install it` }
    : {
        mode: "skip",
        message: `contract fixture tests skipped: ${why}. Install the release from github.com/oasdiff/oasdiff and verify its checksum`,
      };
}

function probeVersion(bin: string): string | undefined {
  if (!existsSync(bin)) return undefined;
  const result = spawnSync(bin, ["--version"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : `exit ${result.status}`;
}

const required = process.env.CONTRACT_REQUIRE_OASDIFF === "1";
const state = availability(required, pinnedBin, probeVersion(pinnedBin), pin);
if (state.mode === "skip") console.warn(state.message);
const withOasdiff = describe.skipIf(state.mode !== "run");
/** Shown in the report: the skip reason when the tests do not run. */
const oasdiffTitle = state.mode === "run" ? "with the pinned oasdiff" : state.message;

// Temporary repositories and fake executables.

let counter = 0;
function freshDir(label: string): string {
  counter += 1;
  const dir = join(scratch, `${label}-${counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function packageJsonWithRealEntry(): string {
  const real = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const entry = real.scripts["contract:check"];
  if (entry === undefined) throw new Error("root package.json has no contract:check script");
  return JSON.stringify({ name: "temp", private: true, scripts: { "contract:check": entry } });
}

function writeContract(repo: string, content: string): void {
  const file = join(repo, contractPath);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
}

/** A repository whose origin/main holds `base` and whose working tree holds `head`. */
function localRepo(base: string | undefined, head: string | undefined): string {
  const repo = freshDir("local");
  git(repo, "init", "--quiet", "--initial-branch=main");
  mkdirSync(join(repo, "scripts"));
  copyFileSync(scriptPath, join(repo, "scripts", "contract-check.sh"));
  writeFileSync(join(repo, "package.json"), packageJsonWithRealEntry());
  if (base !== undefined) writeContract(repo, base);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "base");
  if (base !== undefined) git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  if (head !== undefined) writeContract(repo, head);
  else rmSync(join(repo, contractPath), { force: true });
  return repo;
}

interface FakeOptions {
  version?: string;
  versionStatus?: number;
  breakingStatus?: number;
}

/** A stand-in oasdiff that records its arguments and the two files it was given. */
function fakeOasdiff(options: FakeOptions = {}): { bin: string; log: string } {
  const dir = freshDir("fake");
  const bin = join(dir, "oasdiff");
  const log = join(dir, "log.txt");
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "oasdiff version ${options.version ?? pin}"
  exit ${options.versionStatus ?? 0}
fi
{
  echo "args: $*"
  echo "base: $(cat "$2")"
  echo "head: $(cat "$3")"
} >> "${log}"
exit ${options.breakingStatus ?? 0}
`,
  );
  chmodSync(bin, 0o755);
  return { bin, log };
}

function readLog(log: string): string {
  return existsSync(log) ? readFileSync(log, "utf8") : "";
}

function runLocal(repo: string, bin: string, env: Record<string, string> = {}): Run {
  return run(repo, "bash", ["scripts/contract-check.sh"], { OASDIFF_BIN: bin, ...env });
}

function fixture(name: string): string {
  return readFileSync(join(fixtureDir, name), "utf8");
}

interface ItemsDoc {
  paths: {
    "/v1/items": {
      get: { responses: { "200": { content: { "application/json": { schema: unknown } } } } };
    };
  };
}

const marker = (name: string): string => JSON.stringify({ marker: name });

// AC1: CI revision selection and gate behaviour

describe("contract gate uses the PR base and the pushed commit's first parent", () => {
  /** main: A then C; feature branched from A with B; M is the merge of feature into C (first parent C). */
  function ciRepo(
    contents: Record<"A" | "B" | "C" | "M", string> = {
      A: marker("A"),
      B: marker("B"),
      C: marker("C"),
      M: marker("M"),
    },
  ): { repo: string; a: string; b: string; c: string; m: string } {
    const repo = freshDir("ci");
    git(repo, "init", "--quiet", "--initial-branch=main");
    mkdirSync(join(repo, "scripts"));
    copyFileSync(scriptPath, join(repo, "scripts", "contract-check.sh"));
    writeContract(repo, contents.A);
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "a");
    const a = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "--quiet", "-b", "feature");
    writeContract(repo, contents.B);
    git(repo, "commit", "--quiet", "-am", "b");
    const b = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "--quiet", "main");
    writeContract(repo, contents.C);
    git(repo, "commit", "--quiet", "-am", "c");
    const c = git(repo, "rev-parse", "HEAD");
    git(repo, "merge", "--quiet", "--no-ff", "-s", "ours", "--no-commit", "feature");
    writeContract(repo, contents.M);
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "m");
    const m = git(repo, "rev-parse", "HEAD");
    return { repo, a, b, c, m };
  }

  const ci = (repo: string, bin: string, ...args: string[]): Run =>
    run(repo, "bash", ["scripts/contract-check.sh", "ci", ...args], { OASDIFF_BIN: bin });

  it("runs the gate for pull requests and manual runs with the same pin as the script", () => {
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
    expect(workflowText).toMatch(/^on:\n {2}pull_request:\n {2}workflow_dispatch:\n\n/m);
    expect(workflowText).not.toMatch(/^ {2}push:/m);
    const job = jobBlock(workflowText, "contract");
    expect(job).toContain("bash scripts/contract-check.sh ci");
    expect(job).toContain("github.event_name");
    // The checked commit is github.sha: the merge commit on a pull request (default checkout), the commit a manual run was started on.
    expect(job).toContain(["CHECKED_SHA: $", "{{ github.sha }}"].join(""));
    expect(job).not.toContain("pull_request.head.sha");
    expect(job).toContain(`OASDIFF_VERSION: "${pin}"`);
    expect(job).toMatch(/OASDIFF_SHA256: "[0-9a-f]{64}"/);
    expect(job).toContain("sha256sum -c");
  });

  it("compares the target branch tip with the merge commit on a pull request", () => {
    const { repo, m } = ciRepo();
    const fake = fakeOasdiff();
    expect(ci(repo, fake.bin, "pull_request", m).status).toBe(0);
    const log = readLog(fake.log);
    expect(log).toContain(`base: ${marker("C")}`);
    expect(log).toContain(`head: ${marker("M")}`);
    expect(log).toContain("--fail-on ERR");
  });

  it("compares the pushed commit with its first parent on a push", () => {
    const { repo, m } = ciRepo();
    const fake = fakeOasdiff();
    expect(ci(repo, fake.bin, "push", m).status).toBe(0);
    const log = readLog(fake.log);
    expect(log).toContain(`base: ${marker("C")}`);
    expect(log).toContain(`head: ${marker("M")}`);
  });

  it("contract check by hand: compares a manually started commit with its first parent", () => {
    const { repo, m } = ciRepo();
    const fake = fakeOasdiff();
    expect(ci(repo, fake.bin, "workflow_dispatch", m).status).toBe(0);
    const log = readLog(fake.log);
    expect(log).toContain(`base: ${marker("C")}`);
    expect(log).toContain(`head: ${marker("M")}`);
    const breaking = ci(repo, fakeOasdiff({ breakingStatus: 1 }).bin, "workflow_dispatch", m);
    expect(breaking.status).toBe(1);
    expect(breaking.stderr).toContain("breaking change at error level");
    expect(ci(repo, fakeOasdiff({ breakingStatus: 0 }).bin, "workflow_dispatch", m).status).toBe(0);
  });

  it("fails on an error-level breaking change and passes a compatible one", () => {
    const { repo, m } = ciRepo();
    const breaking = ci(repo, fakeOasdiff({ breakingStatus: 1 }).bin, "push", m);
    expect(breaking.status).toBe(1);
    expect(breaking.stderr).toContain("breaking change at error level");
    expect(ci(repo, fakeOasdiff({ breakingStatus: 0 }).bin, "push", m).status).toBe(0);
  });

  it("fails with a diagnostic when a revision or contract cannot be read", () => {
    const { repo, c, m } = ciRepo();
    const fake = fakeOasdiff();
    const missingRev = ci(repo, fake.bin, "pull_request", "0".repeat(40));
    expect(missingRev.status).toBe(2);
    expect(missingRev.stderr).toContain("cannot be read");

    for (const event of ["pull_request", "push", "workflow_dispatch"]) {
      const root = git(repo, "rev-list", "--max-parents=0", "HEAD");
      const noParent = ci(repo, fake.bin, event, root);
      expect(noParent.status).toBe(2);
      expect(noParent.stderr).toContain("no first parent");
    }

    git(repo, "rm", "--quiet", contractPath);
    git(repo, "commit", "--quiet", "-m", "no contract");
    const noContract = git(repo, "rev-parse", "HEAD");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "still no contract");
    const head = git(repo, "rev-parse", "HEAD");
    const result = ci(repo, fake.bin, "push", head);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(contractPath);
    expect(noContract).not.toBe(head);
    expect(ci(repo, fake.bin, "deployment", m).status).toBe(2);
    expect(ci(repo, fake.bin, "push", c, m).status).toBe(2);
  });

  it("fails with a diagnostic when oasdiff cannot run", () => {
    const { repo, m } = ciRepo();
    const missing = ci(repo, join(scratch, "absent", "oasdiff"), "push", m);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("not found");
    const crashing = ci(repo, fakeOasdiff({ breakingStatus: 102 }).bin, "push", m);
    expect(crashing.status).toBe(2);
    expect(crashing.stderr).toContain("failed to run");
  });

  withOasdiff(oasdiffTitle, () => {
    it("passes when oasdiff reports a breaking finding below error level", () => {
      const repo = freshDir("ci-warning");
      git(repo, "init", "--quiet", "--initial-branch=main");
      mkdirSync(join(repo, "scripts"));
      copyFileSync(scriptPath, join(repo, "scripts", "contract-check.sh"));
      writeContract(repo, fixture("base.json"));
      git(repo, "add", "-A");
      git(repo, "commit", "--quiet", "-m", "base");
      writeContract(repo, fixture("warning-only-parameter-removed.json"));
      git(repo, "commit", "--quiet", "-am", "warning");
      for (const event of ["push", "workflow_dispatch"]) {
        const result = ci(repo, pinnedBin, event, git(repo, "rev-parse", "HEAD"));
        expect(result.status, event).toBe(0);
        expect(result.stdout, event).toContain("request-parameter-removed");
      }
    });

    it("fails a pull request whose head is compatible alone but breaking once merged", () => {
      const base = JSON.parse(fixture("base.json")) as Record<string, unknown>;
      const withNote = JSON.parse(fixture("base.json")) as ItemsDoc;
      const schema = withNote.paths["/v1/items"].get.responses["200"].content["application/json"]
        .schema as { required: string[]; properties: object };
      schema.required.push("note");
      Object.assign(schema.properties, { note: { type: "string" } });
      const described = JSON.stringify({
        ...base,
        info: { title: "Contract fixture", version: "1.0.1" },
      });
      const { repo, a, b, m } = ciRepo({
        A: fixture("base.json"),
        B: described,
        C: JSON.stringify(withNote),
        M: described,
      });
      // The head alone, against the merge base, is compatible.
      const files = freshDir("diverged");
      writeFileSync(join(files, "a.json"), git(repo, "show", `${a}:${contractPath}`));
      writeFileSync(join(files, "b.json"), git(repo, "show", `${b}:${contractPath}`));
      const alone = run(files, pinnedBin, ["breaking", "a.json", "b.json", "--fail-on", "ERR"]);
      expect(alone.status).toBe(0);
      // The merged result against the target branch tip is breaking.
      for (const event of ["pull_request", "workflow_dispatch"]) {
        const merged = ci(repo, pinnedBin, event, m);
        expect(merged.status, event).toBe(1);
        expect(merged.stdout, event).toContain("response-required-property-removed");
      }
    });
  });
});

// AC2: local check

describe("local contract check uses the pinned version against origin main", () => {
  it("reads the working tree and origin/main and invokes the pinned oasdiff", () => {
    const repo = localRepo(marker("origin"), marker("working"));
    const fake = fakeOasdiff();
    expect(runLocal(repo, fake.bin).status).toBe(0);
    const log = readLog(fake.log);
    expect(log).toContain(`base: ${marker("origin")}`);
    expect(log).toContain(`head: ${marker("working")}`);
    expect(log).toContain("breaking");
    expect(log).toContain("--fail-on ERR");
  });

  it("fails with a diagnostic when the baseline cannot be read", () => {
    const noRef = runLocal(localRepo(undefined, marker("working")), fakeOasdiff().bin);
    expect(noRef.status).toBe(2);
    expect(noRef.stderr).toContain("origin/main");
    const repo = localRepo(marker("origin"), marker("working"));
    git(repo, "rm", "--quiet", "--cached", contractPath);
    git(repo, "commit", "--quiet", "-m", "drop contract");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    const noFile = runLocal(repo, fakeOasdiff().bin);
    expect(noFile.status).toBe(2);
    expect(noFile.stderr).toContain(contractPath);
  });

  it("resolves refs/remotes/origin/main, not a local branch or tag of the same name", () => {
    const repo = localRepo(marker("origin"), marker("working"));
    git(repo, "checkout", "--quiet", "-b", "shadow");
    writeContract(repo, marker("shadow"));
    git(repo, "commit", "--quiet", "-am", "shadow");
    git(repo, "branch", "origin/main");
    git(repo, "tag", "origin/main");
    writeContract(repo, marker("working"));
    const fake = fakeOasdiff();
    expect(runLocal(repo, fake.bin).status).toBe(0);
    expect(readLog(fake.log)).toContain(`base: ${marker("origin")}`);

    const bare = localRepo(undefined, marker("working"));
    git(bare, "branch", "origin/main");
    const missing = runLocal(bare, fakeOasdiff().bin);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("refs/remotes/origin/main");

    const literal = localRepo(undefined, marker("working"));
    git(literal, "branch", "refs/remotes/origin/main");
    git(literal, "tag", "refs/remotes/origin/main");
    const shadowed = runLocal(literal, fakeOasdiff().bin);
    expect(shadowed.status).toBe(2);
    expect(shadowed.stderr).toContain("refs/remotes/origin/main");
  });

  it("gives oasdiff a script-owned config and refuses external references", () => {
    const repo = localRepo(marker("origin"), marker("working"));
    const fake = fakeOasdiff();
    expect(runLocal(repo, fake.bin, { OASDIFF_CONFIG: "/elsewhere/config.yaml" }).status).toBe(0);
    const args = readLog(fake.log);
    expect(args).toMatch(/--config \S+oasdiff-config\.yaml/);
    expect(args).not.toContain("/elsewhere");
    expect(args).toContain("--allow-external-refs=false");
  });

  it("fails with a diagnostic when the working-tree contract cannot be read", () => {
    const result = runLocal(localRepo(marker("origin"), undefined), fakeOasdiff().bin);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("working-tree");
  });

  it("fails with a diagnostic when the pinned executable is unavailable", () => {
    const repo = localRepo(marker("origin"), marker("working"));
    const missing = runLocal(repo, join(scratch, "absent", "oasdiff"));
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain(`pinned oasdiff ${pin} not found`);
    const wrongVersion = runLocal(repo, fakeOasdiff({ version: "0.0.1" }).bin);
    expect(wrongVersion.status).toBe(2);
    expect(wrongVersion.stderr).toContain(`expected oasdiff version ${pin}`);
  });

  it("fails with a diagnostic when the pinned executable is present but fails to run", () => {
    const repo = localRepo(marker("origin"), marker("working"));
    const noVersion = runLocal(repo, fakeOasdiff({ versionStatus: 3 }).bin);
    expect(noVersion.status).toBe(2);
    expect(noVersion.stderr).toContain("failed to run");
    const crashes = runLocal(repo, fakeOasdiff({ breakingStatus: 102 }).bin);
    expect(crashes.status).toBe(2);
    expect(crashes.stderr).toContain("failed to run");
  });

  withOasdiff(oasdiffTitle, () => {
    const check = (head: string): Run => {
      const repo = localRepo(fixture("base.json"), head);
      return run(repo, "pnpm", ["--silent", "contract:check"], { OASDIFF_BIN: pinnedBin });
    };

    it("ignores an oasdiff config in the checkout or in OASDIFF_CONFIG", () => {
      const repo = localRepo(fixture("base.json"), fixture("removed-required-response-field.json"));
      const config = join(repo, ".oasdiff.yaml");
      writeFileSync(config, 'unmatch-path: ".*"\n');
      expect(runLocal(repo, pinnedBin).status).toBe(1);
      expect(runLocal(repo, pinnedBin, { OASDIFF_CONFIG: config }).status).toBe(1);
    });

    it("does not resolve an external reference in the contract", () => {
      const external = JSON.parse(fixture("base.json")) as ItemsDoc;
      external.paths["/v1/items"].get.responses["200"].content["application/json"].schema = {
        $ref: "./other.json#/Item",
      };
      const repo = localRepo(fixture("base.json"), JSON.stringify(external));
      writeFileSync(join(repo, "other.json"), JSON.stringify({ Item: { type: "object" } }));
      const result = runLocal(repo, pinnedBin);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("external reference");
    });

    it("pnpm contract:check exits zero on a compatible working-tree contract", () => {
      expect(check(fixture("added-optional-response-field.json")).status).toBe(0);
    });

    it("pnpm contract:check exits non-zero on a breaking working-tree contract", () => {
      const result = check(fixture("removed-required-response-field.json"));
      expect(result.status).not.toBe(0);
      expect(result.stdout).toContain("response-required-property-removed");
    });

    it("pnpm contract:check exits zero when the finding is below error level", () => {
      const result = check(fixture("warning-only-parameter-removed.json"));
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("request-parameter-removed");
    });
  });
});

// AC3: fixtures against the real oasdiff

describe("contract check fails on breaking fixtures and passes on compatible ones", () => {
  it("decides whether to run, skip with a message, or fail when the executable is missing", () => {
    expect(availability(false, "/x/oasdiff", `oasdiff version ${pin}`, pin).mode).toBe("run");
    expect(availability(true, "/x/oasdiff", `oasdiff version ${pin}`, pin).mode).toBe("run");
    const skipped = availability(false, "/x/oasdiff", undefined, pin);
    expect(skipped).toMatchObject({ mode: "skip" });
    expect("message" in skipped ? skipped.message : "").toContain("skipped");
    expect("message" in skipped ? skipped.message : "").toContain(pin);
    expect(availability(true, "/x/oasdiff", undefined, pin).mode).toBe("fail");
    expect(availability(true, "/x/oasdiff", "oasdiff version 0.0.1", pin).mode).toBe("fail");
  });

  it("has the pinned oasdiff when CI requires it", () => {
    if (state.mode === "fail") expect.fail(state.message);
  });

  it("runs from the contract job with the same pin, requiring the executable", () => {
    const job = jobBlock(workflowText, "contract");
    expect(job).toContain(`OASDIFF_VERSION: "${pin}"`);
    expect(job).toMatch(/CONTRACT_REQUIRE_OASDIFF: "1"/);
    expect(job).toContain("vitest run test/contract-check.test.ts");
  });

  withOasdiff(oasdiffTitle, () => {
    const outcome = (head: string): number | null =>
      runLocal(localRepo(fixture("base.json"), fixture(head)), pinnedBin).status;

    it("fails for a removed required response field", () => {
      expect(outcome("removed-required-response-field.json")).toBe(1);
    });

    it("fails for a new required query parameter", () => {
      expect(outcome("new-required-query-param.json")).toBe(1);
    });

    it("passes for a copy that only adds an optional response field", () => {
      expect(outcome("added-optional-response-field.json")).toBe(0);
    });

    it("passes for the current document", () => {
      const current = readFileSync(join(repoRoot, contractPath), "utf8");
      expect(runLocal(localRepo(current, current), pinnedBin).status).toBe(0);
    });
  });
});

// AC4: documentation

describe("contract check is documented", () => {
  it("lists pnpm contract:check in the README.md commands table", () => {
    const text = readFileSync(join(repoRoot, "README.md"), "utf8");
    expect(contractCheckRows(text)).toHaveLength(1);
  });

  it("does not count a contract:check row moved into another table", () => {
    const text = readFileSync(join(repoRoot, "README.md"), "utf8");
    const row = contractCheckRows(text)[0] ?? "";
    expect(row).not.toBe("");
    const without = text
      .split("\n")
      .filter((line) => line !== row)
      .join("\n");
    const moved = `${without}\n\n## Other\n\n| Command | What it does |\n|---|---|\n${row}\n`;
    expect(contractCheckRows(moved)).toEqual([]);
  });

  it("does not read a later table when the Commands table is gone", () => {
    const text = readFileSync(join(repoRoot, "README.md"), "utf8");
    const table = commandsTableLines(text);
    expect(table.length).toBeGreaterThan(2);
    const gone = text
      .split("\n")
      .filter((line) => !table.includes(line))
      .join("\n");
    const later = `${gone}\n\n## Other\n\n${table.join("\n")}\n`;
    expect(contractCheckRows(later)).toEqual([]);
  });

  it("names the contract gate in section 7 of the code stack doc", () => {
    const section = sectionSeven(
      readFileSync(join(repoRoot, "docs", "whenture-code-stack.md"), "utf8"),
    );
    expect(section).toContain(".github/workflows/ci.yml");
    expect(section).toContain("`contract`");
    expect(section).toContain("scripts/contract-check.sh");
  });
});

// Helpers for the document checks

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

/** The Commands table rows for pnpm contract:check. */
function contractCheckRows(text: string): string[] {
  return commandsTableLines(text).filter((line) => line.startsWith("| `pnpm contract:check` |"));
}

function jobBlock(text: string, name: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(`  ${name}:`);
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}\S/.test(lines[i] ?? "") || /^\S/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function sectionRange(text: string): { start: number; end: number } {
  const lines = text.split("\n");
  const first = lines.findIndex((l) => l.startsWith("## 7. "));
  const next = lines.findIndex((l, i) => i > first && l.startsWith("## "));
  return { start: first + 1, end: next === -1 ? lines.length : next };
}

function sectionSeven(text: string): string {
  const { start, end } = sectionRange(text);
  return text
    .split("\n")
    .slice(start - 1, end)
    .join("\n");
}
