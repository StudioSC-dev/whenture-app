import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repoRoot } from "./helpers.ts";

/*
 * AC2 and AC3: the deploy, uptime and backup workflows are safe to have in a public repo. Each rule
 * is a function that lists what is wrong with a parsed workflow, so a test can feed it a broken
 * copy and see it fail. The shell parts that decide (the ref guard, the migration wait, the uptime
 * check) are also run, with a fake `az` and a local server.
 */

// The workflows are YAML; the parser is the one the workspace already has (packages/db).
const { parse } = createRequire(join(repoRoot, "packages/db/package.json"))("yaml") as {
  parse: (text: string) => unknown;
};

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  if?: unknown;
  shell?: string;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
  "continue-on-error"?: unknown;
};
type Job = {
  if?: unknown;
  uses?: unknown;
  environment?: unknown;
  permissions?: unknown;
  env?: Record<string, unknown>;
  steps?: Step[];
  "continue-on-error"?: unknown;
};
type Workflow = {
  "run-name"?: unknown;
  on?: unknown;
  permissions?: unknown;
  concurrency?: unknown;
  jobs?: Record<string, Job>;
};

function load(name: string): Workflow {
  return parse(readFileSync(join(repoRoot, ".github/workflows", name), "utf8")) as Workflow;
}

function jobs(w: Workflow): [string, Job][] {
  return Object.entries(w.jobs ?? {});
}

function onlyJob(w: Workflow): Job {
  const all = jobs(w);
  const first = all[0];
  if (all.length !== 1 || first === undefined) throw new Error("expected exactly one job");
  return first[1];
}

function stepsOf(w: Workflow): Step[] {
  return onlyJob(w).steps ?? [];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const TAG = `ghcr.io/studiosc-dev/whenture-api:\${{ github.sha }}`;
const GATE = "github.event_name == 'workflow_dispatch' || vars.WHENTURE_LIVE == 'true'";
const NOT_IMAGE_ONLY = `\${{ !inputs.image_only }}`;
/** The runbook tells a full deploy from an image-only push by this title. */
const RUN_NAME = `\${{ inputs.image_only && 'deploy, image only' || 'deploy, full' }}`;
const ADDRESS = "https://whenture.studiosc.dev";
const DEPLOY_PERMISSIONS = { contents: "read", packages: "write", "id-token": "write" };
const READ_ONLY = { contents: "read" };
const AZURE_IDS = ["AZURE_CLIENT_ID", "AZURE_TENANT_ID", "AZURE_SUBSCRIPTION_ID"];
/** The only secrets deploy.yml may read. */
const DEPLOY_SECRETS = ["GITHUB_TOKEN", ...AZURE_IDS];

/** Steps that use an action, or jobs that call a reusable workflow, outside the allowed list. */
function outsideActions(w: Workflow): string[] {
  const allowed =
    /^(?:(?:actions|github)\/[\w.-]+(?:\/[\w./-]+)?|jdx\/mise-action|docker\/setup-buildx-action|docker\/build-push-action)@[\w.-]+$/;
  const used = jobs(w).flatMap(([, job]) => [
    ...(job.uses === undefined ? [] : [String(job.uses)]),
    ...(job.steps ?? []).flatMap((step) => (step.uses === undefined ? [] : [String(step.uses)])),
  ]);
  return used.filter((uses) => !allowed.test(uses)).map((uses) => `outside action ${uses}`);
}

/**
 * Every secret the workflow reads, and a problem for any read that names none (secrets[...], toJSON).
 * GitHub expressions ignore case in context and secret names, so `Secrets.x` is `secrets.X`.
 */
function secretReads(w: Workflow): { names: string[]; problems: string[] } {
  const text = JSON.stringify(w);
  const names = [...text.matchAll(/\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)/gi)].map((m) =>
    (m[1] ?? "").toUpperCase(),
  );
  const all = [...text.matchAll(/\bsecrets\b/gi)].length;
  return {
    names,
    problems: all === names.length ? [] : ["secrets read without a plain name"],
  };
}

function permissionProblems(w: Workflow, expected: Record<string, string>): string[] {
  const problems: string[] = [];
  if (!sameJson(w.permissions, expected)) problems.push("top-level permissions are not exact");
  for (const [id, job] of jobs(w)) {
    if (job.permissions !== undefined && !sameJson(job.permissions, expected))
      problems.push(`job ${id} permissions are not exact`);
  }
  return problems;
}

/** Each job starts only by hand or, on a schedule, once WHENTURE_LIVE is true. */
function gateProblems(w: Workflow): string[] {
  return jobs(w)
    .filter(([, job]) => job.if !== GATE)
    .map(([id]) => `job ${id} is not gated on WHENTURE_LIVE`);
}

function noSkippedFailures(w: Workflow): string[] {
  return jobs(w).flatMap(([id, job]) => [
    ...(job["continue-on-error"] === undefined ? [] : [`job ${id} continues on error`]),
    ...(job.steps ?? [])
      .filter((step) => step["continue-on-error"] !== undefined)
      .map((step) => `step ${step.name ?? step.uses ?? step.run} continues on error`),
  ]);
}

/** The cron of the uptime check: one fixed minute from 1 to 59, four hours exactly six apart. */
function uptimeCronProblems(cron: string): string[] {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return [`cron ${cron} does not have 5 fields`];
  const [minute = "", hours = "", ...rest] = fields;
  const problems: string[] = [];
  if (!/^\d{1,2}$/.test(minute) || Number(minute) < 1 || Number(minute) > 59)
    problems.push(`minute ${minute} is not one fixed minute from 1 to 59`);
  const list = hours.split(",");
  const values = list.map(Number);
  const plain = list.every((h) => /^\d{1,2}$/.test(h)) && values.every((h) => h <= 23);
  const apart =
    plain &&
    values.length === 4 &&
    values.every((h, i) => i === 0 || h - (values[i - 1] ?? 0) === 6) &&
    (values[0] ?? 24) < 6;
  if (!apart) problems.push(`hours ${hours} are not four hours exactly six apart`);
  if (rest.join(" ") !== "* * *") problems.push(`cron ${cron} is not daily`);
  return problems;
}

function scheduleOf(w: Workflow): unknown {
  return isObject(w.on) ? w.on.schedule : undefined;
}

function deployProblems(w: Workflow): string[] {
  const problems: string[] = [];
  const on = w.on;
  if (!isObject(on) || !sameJson(Object.keys(on), ["workflow_dispatch"])) {
    problems.push("triggers are not only workflow_dispatch");
  }
  const dispatch = isObject(on) ? on.workflow_dispatch : undefined;
  const inputs = isObject(dispatch) ? dispatch.inputs : undefined;
  if (!isObject(inputs) || !sameJson(Object.keys(inputs), ["image_only"])) {
    problems.push("the inputs are not exactly image_only");
  }
  const imageOnly = isObject(inputs) ? inputs.image_only : undefined;
  if (!isObject(imageOnly) || imageOnly.type !== "boolean")
    problems.push("image_only is not a boolean");
  if (!isObject(imageOnly) || imageOnly.default !== false)
    problems.push("image_only does not default to false");

  problems.push(...permissionProblems(w, DEPLOY_PERMISSIONS));
  if (jobs(w).length !== 1) return [...problems, "expected exactly one job"];
  const job = onlyJob(w);
  if (!sameJson(job.permissions, DEPLOY_PERMISSIONS))
    problems.push("the job's permissions are not exact");
  if (job.environment !== "production" && !sameJson(job.environment, { name: "production" }))
    problems.push("the job is not in the environment production");
  if (job.if !== undefined) problems.push("the job has a condition");

  const concurrency = w.concurrency;
  if (!isObject(concurrency) || !concurrency.group || concurrency["cancel-in-progress"] !== false)
    problems.push("concurrency is not set with cancel-in-progress false");

  if (w["run-name"] !== RUN_NAME) problems.push("the run name does not say image only or full");

  const steps = job.steps ?? [];
  const first = steps[0];
  // The guard reads REF, so REF itself must be the real ref, not a copy of it under another name.
  const refFromEnv = first?.env?.REF === `\${{ github.ref }}`;
  if (
    first === undefined ||
    first.uses !== undefined ||
    first.if !== undefined ||
    !refFromEnv ||
    !(first.run ?? "").includes("refs/heads/main") ||
    !/\bexit 1\b/.test(first.run ?? "")
  ) {
    problems.push("the first step does not refuse a ref other than main");
  }

  const secrets = secretReads(w);
  problems.push(...secrets.problems);
  for (const name of secrets.names)
    if (!DEPLOY_SECRETS.includes(name)) problems.push(`reads the secret ${name}`);

  // The Azure ids are secrets so that the public run logs mask them; never variables.
  const text = JSON.stringify(w);
  for (const id of AZURE_IDS) {
    if (!secrets.names.includes(id)) problems.push(`${id} does not come from secrets`);
    if (new RegExp(`\\bvars\\.${id}\\b`, "i").test(text)) problems.push(`${id} comes from vars`);
  }
  if (job.env?.AZURE_RESOURCE_GROUP !== `\${{ vars.AZURE_RESOURCE_GROUP }}`)
    problems.push("the resource group does not come from vars");
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text))
    problems.push("an id is written in the workflow");

  // The push: one build-push step, with apps/api/Dockerfile and the commit SHA tag only.
  const pushes = steps.filter((s) => String(s.uses ?? "").startsWith("docker/build-push-action@"));
  const push = pushes[0];
  if (pushes.length !== 1 || push === undefined) {
    problems.push("expected exactly one build and push step");
  } else {
    if (push.with?.push !== true) problems.push("the build does not push");
    if (push.with?.file !== "apps/api/Dockerfile")
      problems.push("not built with apps/api/Dockerfile");
    if (push.with?.context !== ".") problems.push("not built from the repo root");
    if (push.with?.tags !== TAG) problems.push("the pushed tag is not the commit SHA tag alone");
  }
  if (job.env?.IMAGE !== TAG) problems.push("IMAGE is not the commit SHA tag");
  if (/:latest\b/i.test(text)) problems.push("a latest tag");
  if (/ghcr\.io\/\S/.test(text.split(TAG).join(""))) problems.push("another image name");
  for (const step of steps) {
    if (/\bdocker\s+(?:image\s+)?(?:push|tag)\b|imagetools/.test(step.run ?? ""))
      problems.push(`step ${step.name} pushes or tags by hand`);
  }

  // Azure: signed in with the runner's OpenID Connect token, no password or secret argument.
  const logins = steps.filter((s) => /\baz login\b/.test(s.run ?? ""));
  const login = logins[0];
  if (logins.length !== 1 || login === undefined) {
    problems.push("expected exactly one Azure sign-in step");
  } else {
    const run = login.run ?? "";
    for (const needed of [
      "--service-principal",
      '--federated-token "$token"',
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      "audience=api%3A%2F%2FAzureADTokenExchange",
    ])
      if (!run.includes(needed)) problems.push(`the Azure sign-in lacks ${needed}`);
    if (/--password|\s-p\s|--secret|client-secret|--certificate/.test(run))
      problems.push("the Azure sign-in passes a password or secret");
    if (/\$\{\{/.test(run)) problems.push("the Azure sign-in puts an expression in its script");
  }

  // With image_only nothing after the push runs; otherwise the order is migrate, update, wait.
  const pushAt = push === undefined ? -1 : steps.indexOf(push);
  steps.forEach((step, i) => {
    if (i > pushAt && step.if !== NOT_IMAGE_ONLY)
      problems.push(`step ${step.name ?? i} after the push runs with image_only`);
    if (i <= pushAt && step.if !== undefined)
      problems.push(`step ${step.name ?? i} has a condition`);
  });
  const indexOf = (match: RegExp) => steps.findIndex((s) => match.test(s.run ?? ""));
  const loginAt = steps.indexOf(login as Step);
  const migrateAt = indexOf(/az containerapp job start --name whenture-migrate\b/);
  const updateAt = indexOf(/az containerapp update --name whenture-api\b/);
  const waitAt = indexOf(/az containerapp revision show\b[\s\S]*Healthy/);
  const migrate = steps[migrateAt]?.run ?? "";
  if (migrateAt < 0) problems.push("whenture-migrate is not started");
  if (
    !/az containerapp job update --name whenture-migrate [^\n]*\\\n\s*--image "\$IMAGE"/.test(
      migrate,
    ) ||
    migrate.indexOf("job update") > migrate.indexOf("job start")
  )
    problems.push("whenture-migrate is not set to the pushed image before it starts");
  if (!/job execution show/.test(migrate) || !/Succeeded\)\s*\n[^\n]*\n\s*exit 0/.test(migrate))
    problems.push("the migration's execution is not waited for");
  if (!/--image "\$IMAGE"/.test(steps[updateAt]?.run ?? ""))
    problems.push("whenture-api is not set to the pushed image");
  if (updateAt < 0 || migrateAt < 0 || updateAt <= migrateAt)
    problems.push("the app is updated before the migration");
  if (/az containerapp update\b/.test(migrate)) problems.push("the migration step updates the app");
  if (waitAt < 0 || waitAt < updateAt)
    problems.push("no wait for a healthy revision after the update");
  if (loginAt < 0 || loginAt <= pushAt || (migrateAt >= 0 && loginAt > migrateAt))
    problems.push("Azure is not signed in to between the push and the migration");
  const updates = steps.filter((s) => /az containerapp update\b/.test(s.run ?? ""));
  if (updates.length !== 1) problems.push("the app is updated in more than one step");

  problems.push(...noSkippedFailures(w), ...outsideActions(w));
  return problems;
}

function uptimeProblems(w: Workflow): string[] {
  const problems: string[] = [];
  const on = w.on;
  if (!isObject(on) || !sameJson(Object.keys(on).sort(), ["schedule", "workflow_dispatch"]))
    problems.push("triggers are not a schedule and workflow_dispatch");
  const schedule = scheduleOf(w);
  if (!Array.isArray(schedule) || schedule.length !== 1) {
    problems.push("not exactly one cron");
  } else {
    const entry: unknown = schedule[0];
    const cron = isObject(entry) ? entry.cron : undefined;
    if (typeof cron !== "string") problems.push("the schedule has no cron");
    else problems.push(...uptimeCronProblems(cron));
  }
  const dispatch = isObject(on) ? on.workflow_dispatch : undefined;
  const inputs = isObject(dispatch) ? dispatch.inputs : undefined;
  const baseUrl = isObject(inputs) ? inputs.base_url : undefined;
  if (!isObject(inputs) || !sameJson(Object.keys(inputs), ["base_url"]))
    problems.push("the inputs are not exactly base_url");
  if (!isObject(baseUrl) || baseUrl.default !== ADDRESS)
    problems.push("base_url does not default to the real address");

  problems.push(...permissionProblems(w, READ_ONLY), ...gateProblems(w));
  for (const [id, job] of jobs(w))
    if (job.environment !== undefined) problems.push(`job ${id} has an environment`);
  if (/\bsecrets\b/i.test(JSON.stringify(w))) problems.push("reads a secret");

  const steps = jobs(w).flatMap(([, job]) => job.steps ?? []);
  const checks = steps.filter((s) => /\/healthz/.test(s.run ?? ""));
  const check = checks[0];
  if (checks.length !== 1 || check === undefined) {
    problems.push("expected exactly one check step");
  } else {
    const run = check.run ?? "";
    const expected = `\${{ github.event_name == 'workflow_dispatch' && inputs.base_url || '${ADDRESS}' }}`;
    if (check.env?.BASE_URL !== expected)
      problems.push("a scheduled run does not use the real address");
    if (/\$\{\{/.test(run)) problems.push("the check puts an expression in its script");
    const curls = run.match(/\bcurl\b/g)?.length ?? 0;
    const limited = run.match(/\bcurl\b[^\n]*--max-time 90\b/g)?.length ?? 0;
    if (curls < 2 || limited !== curls) problems.push("a request is not limited to 90 s");
    if (!run.includes('"$base/healthz"') || !run.includes('"$base/v1/me"'))
      problems.push("the check does not ask /healthz and /v1/me");
    if (!/\bif \[ "\$status" != 200 \]/.test(run) || !/\bif \[ "\$status" != 401 \]/.test(run))
      problems.push("the check does not insist on 200 and 401");
    if (!run.includes(`jq -se 'length == 1 and .[0] == {"ok": true}' "$body"`))
      problems.push('the check does not insist on one document, {"ok":true}');
    if (check.if !== undefined) problems.push("the check step has a condition");
  }
  problems.push(...noSkippedFailures(w), ...outsideActions(w));
  return problems;
}

function backupProblems(w: Workflow): string[] {
  const problems: string[] = [];
  const on = w.on;
  if (!isObject(on) || !sameJson(Object.keys(on).sort(), ["schedule", "workflow_dispatch"]))
    problems.push("triggers are not a schedule and workflow_dispatch");
  if (!sameJson(scheduleOf(w), [{ cron: "17 19 * * *" }]))
    problems.push("the schedule is not 17 19 * * *");
  if (isObject(on) && on.workflow_dispatch !== null) problems.push("the manual run takes inputs");

  problems.push(...permissionProblems(w, READ_ONLY), ...gateProblems(w));
  if (jobs(w).length !== 1) return [...problems, "expected exactly one job"];
  const job = onlyJob(w);
  if (job.environment !== "backup" && !sameJson(job.environment, { name: "backup" }))
    problems.push("the job is not in the environment backup");

  const secrets = secretReads(w);
  problems.push(...secrets.problems);
  for (const name of secrets.names)
    if (!name.startsWith("BACKUP_")) problems.push(`reads the secret ${name}`);

  const steps = job.steps ?? [];
  const checkouts = steps.filter((s) => String(s.uses ?? "").startsWith("actions/checkout@"));
  if (checkouts.length !== 1 || checkouts[0]?.with?.ref !== "main")
    problems.push("does not check out main");
  const backupAt = steps.findIndex((s) => s.run === "pnpm --filter @whenture/backup backup");
  const ageAt = steps.findIndex((s) => s.run === "pnpm --filter @whenture/backup age-check");
  const backup = steps[backupAt];
  if (backup === undefined) problems.push("does not run backup");
  else if (!/\/packages\/backup\/pg18\/pg_dump$/.test(String(backup.env?.PG_DUMP_BIN ?? "")))
    problems.push("backup does not use the pg18 wrapper");
  // The host and the user are masked first: GitHub masks the URL only as a whole.
  const maskAt = steps.findIndex((s) => (s.run ?? "").includes("::add-mask::"));
  const mask = steps[maskAt];
  if (
    mask === undefined ||
    maskAt > backupAt ||
    mask.env?.BACKUP_DATABASE_URL !== `\${{ secrets.BACKUP_DATABASE_URL }}` ||
    !/\burl\.hostname\b/.test(mask.run ?? "") ||
    !/\burl\.username\b/.test(mask.run ?? "")
  )
    problems.push("the database host and user are not masked before the backup");
  if (steps.some((s) => /\bset -[a-z]*x|\bbash -[a-z]*x|set -o xtrace/.test(s.run ?? "")))
    problems.push("a step traces its commands");
  if (ageAt < 0 || ageAt < backupAt) problems.push("age-check does not run after backup");
  if (steps.indexOf(checkouts[0] as Step) > backupAt) problems.push("backup runs before checkout");
  for (const step of steps)
    if (step.if !== undefined) problems.push(`step ${step.name ?? step.run} has a condition`);
  problems.push(...noSkippedFailures(w), ...outsideActions(w));
  return problems;
}

/** Runs a script under bash with `env` added, returning its exit code and output. */
function bash(
  script: string,
  env: Record<string, string>,
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

describe("deploy.yml is safe to have in a public repo", () => {
  const deploy = load("deploy.yml");
  const steps = stepsOf(deploy);

  it("passes every rule", () => {
    expect(deployProblems(deploy)).toEqual([]);
  });

  it("runs only by hand with one boolean input image_only, default false", () => {
    expect(deploy.on).toEqual({
      workflow_dispatch: {
        inputs: { image_only: expect.objectContaining({ type: "boolean", default: false }) },
      },
    });
  });

  it("is in production, one run at a time, with exactly the three permissions", () => {
    const job = onlyJob(deploy);
    expect(job.environment).toBe("production");
    expect(deploy.concurrency).toEqual({ group: "deploy", "cancel-in-progress": false });
    expect(deploy.permissions).toEqual(DEPLOY_PERMISSIONS);
    expect(job.permissions).toEqual(DEPLOY_PERMISSIONS);
  });

  it("the first step fails unless the ref is refs/heads/main", async () => {
    expect(steps[0]?.env).toEqual({ REF: `\${{ github.ref }}` });
    const guard = steps[0]?.run ?? "";
    expect((await bash(guard, { REF: "refs/heads/main" })).code).toBe(0);
    for (const ref of [
      "refs/heads/feat/x",
      "refs/heads/mainline",
      "refs/tags/v1",
      "refs/pull/1/merge",
      "",
    ]) {
      const result = await bash(guard, { REF: ref });
      expect(result.code, ref).not.toBe(0);
    }
  });

  it("reads only GITHUB_TOKEN and the three Azure ids as secrets, and the resource group from vars", () => {
    expect([...new Set(secretReads(deploy).names)].sort()).toEqual([...DEPLOY_SECRETS].sort());
    const login = steps.find((s) => /\baz login\b/.test(s.run ?? ""));
    expect(login?.env).toEqual({
      AZURE_CLIENT_ID: `\${{ secrets.AZURE_CLIENT_ID }}`,
      AZURE_TENANT_ID: `\${{ secrets.AZURE_TENANT_ID }}`,
      AZURE_SUBSCRIPTION_ID: `\${{ secrets.AZURE_SUBSCRIPTION_ID }}`,
    });
    expect(onlyJob(deploy).env?.AZURE_RESOURCE_GROUP).toBe(`\${{ vars.AZURE_RESOURCE_GROUP }}`);
  });

  it("pushes only the commit SHA tag, built with apps/api/Dockerfile", () => {
    const push = steps.find((s) => String(s.uses).startsWith("docker/build-push-action@"));
    expect(push?.with).toMatchObject({
      context: ".",
      file: "apps/api/Dockerfile",
      push: true,
      tags: TAG,
    });
    expect(onlyJob(deploy).env?.IMAGE).toBe(TAG);
  });

  describe("the migration wait, run with a fake az", () => {
    let dir = "";
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "whenture-fake-az-"));
      writeFileSync(
        join(dir, "az"),
        [
          "#!/usr/bin/env bash",
          'printf "%s\\n" "$*" >> "$AZ_LOG"',
          'case "$*" in',
          '  *"job start"*) printf "%s\\n" "$AZ_EXECUTION" ;;',
          '  *"job execution show"*)',
          // Only the execution the fake started (or AZ_KNOWN) exists; any other name is an error.
          `    case " $* " in *" --job-execution-name \${AZ_KNOWN:-$AZ_EXECUTION} "*) ;; *) exit 1 ;; esac`,
          '    n=$(( $(cat "$AZ_COUNT" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$AZ_COUNT"',
          `    sed -n "\${n}p" "$AZ_STATUS" ;;`,
          "esac",
          "",
        ].join("\n"),
      );
      writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(dir, "az"), 0o755);
      chmodSync(join(dir, "sleep"), 0o755);
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const migrate = () => steps.find((s) => /job start/.test(s.run ?? ""))?.run ?? "";

    async function runWith(
      statuses: string[],
      execution = "whenture-migrate-1",
      known = "",
      script = migrate(),
    ) {
      const run = mkdtempSync(join(dir, "run-"));
      writeFileSync(join(run, "status"), statuses.map((s) => `${s}\n`).join(""));
      const result = await bash(script, {
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        AZ_LOG: join(run, "log"),
        AZ_COUNT: join(run, "count"),
        AZ_STATUS: join(run, "status"),
        AZ_EXECUTION: execution,
        AZ_KNOWN: known,
        IMAGE: "ghcr.io/studiosc-dev/whenture-api:0123abc",
        AZURE_RESOURCE_GROUP: "group",
      });
      let log = "";
      try {
        log = readFileSync(join(run, "log"), "utf8");
      } catch {}
      return { ...result, calls: log.trim().split("\n") };
    }

    it("sets the job to the pushed image, starts it, and passes once the execution succeeded", async () => {
      const result = await runWith(["Running", "", "Running", "Succeeded"]);
      expect(result.code).toBe(0);
      expect(result.calls[0]).toBe(
        "containerapp job update --name whenture-migrate --resource-group group --image ghcr.io/studiosc-dev/whenture-api:0123abc --output none",
      );
      expect(result.calls[1]).toMatch(/^containerapp job start --name whenture-migrate /);
      const polls = result.calls.filter((c) => c.includes("job execution show"));
      expect(polls).toHaveLength(4);
      for (const poll of polls)
        expect(` ${poll} `).toContain(" --job-execution-name whenture-migrate-1 ");
      expect(result.calls.every((c) => !c.includes("containerapp update"))).toBe(true);
    });

    const appUpdates = (calls: string[]) => calls.filter((c) => /^containerapp update\b/.test(c));

    /** What is wrong with a migration script on a failed migration, found by running it. */
    async function failedMigrationProblems(script: string): Promise<string[]> {
      const problems: string[] = [];
      const cases: [string, string[], string][] = [
        ["Failed", ["Running", "Failed"], "whenture-migrate-1"],
        ["Stopped", ["Stopped"], "whenture-migrate-1"],
        ["Degraded", ["Degraded"], "whenture-migrate-1"],
        ["never ends", Array(70).fill("Running"), "whenture-migrate-1"],
        ["never starts", ["Succeeded"], ""],
      ];
      for (const [name, statuses, execution] of cases) {
        const result = await runWith(statuses, execution, "", script);
        if (result.code === 0) problems.push(`passes when the migration ${name}`);
        if (appUpdates(result.calls).length !== 0)
          problems.push(`updates the app when the migration ${name}`);
      }
      return problems;
    }

    it("fails the deploy and updates no app when the execution fails, stops, degrades, never ends or never starts", async () => {
      expect(await failedMigrationProblems(migrate())).toEqual([]);
    });

    it("finds a migration step that updates the app before it starts the job", async () => {
      const update = steps.find((s) =>
        /az containerapp update --name whenture-api/.test(s.run ?? ""),
      );
      const inside = migrate().replace(
        "execution=$(az containerapp job start",
        `${update?.run ?? ""}execution=$(az containerapp job start`,
      );
      expect(inside).not.toBe(migrate());
      expect(await failedMigrationProblems(inside)).toContain(
        "updates the app when the migration Failed",
      );
    });

    it("fails when only another execution succeeded: every poll names the one it started", async () => {
      const result = await runWith(
        Array(70).fill("Succeeded"),
        "whenture-migrate-1",
        "whenture-migrate-0",
      );
      expect(result.code).not.toBe(0);
      expect(appUpdates(result.calls)).toEqual([]);
      const polls = result.calls.filter((c) => c.includes("job execution show"));
      expect(polls).toHaveLength(60);
      for (const poll of polls)
        expect(` ${poll} `).toContain(" --job-execution-name whenture-migrate-1 ");
    });
  });

  describe("the health wait, run with a fake az, curl and sleep", () => {
    const IMAGE = "ghcr.io/studiosc-dev/whenture-api:0123abc";
    let dir = "";
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "whenture-fake-wait-"));
      const fakes: Record<string, string[]> = {
        // Each poll reads the next line of the image, health, weight, body and code files (the last
        // repeats). The waking request starts a poll; only a counted request reads the answer.
        az: [
          "#!/usr/bin/env bash",
          'case "$*" in',
          "  *ingress.fqdn*) echo app.example.test ;;",
          "  *latestReadyRevisionName*) echo whenture-api--rev2 ;;",
          '  *"containers[0].image"*) sed -n "$(cat "$WAIT_POLL")p" "$WAIT_IMAGE" ;;',
          '  *healthState*) sed -n "$(cat "$WAIT_POLL")p" "$WAIT_HEALTH" ;;',
          '  *trafficWeight*) sed -n "$(cat "$WAIT_POLL")p" "$WAIT_WEIGHT" ;;',
          "  *) exit 1 ;;",
          "esac",
        ],
        curl: [
          "#!/usr/bin/env bash",
          'case " $* " in *" -o /dev/null "*)',
          '  echo wake >> "$WAIT_CURLS"',
          '  echo $(( $(cat "$WAIT_POLL") + 1 )) > "$WAIT_POLL"; exit 0 ;;',
          "esac",
          'echo answer >> "$WAIT_CURLS"; n=$(cat "$WAIT_POLL")',
          `body=$(sed -n "\${n}p" "$WAIT_BODY"); code=$(sed -n "\${n}p" "$WAIT_CODE")`,
          '[ "$code" = none ] && exit 7',
          'printf "%s\\n%s" "$body" "$code"',
        ],
        sleep: ["#!/bin/sh", "exit 0"],
      };
      for (const [name, lines] of Object.entries(fakes)) {
        writeFileSync(join(dir, name), `${lines.join("\n")}\n`);
        chmodSync(join(dir, name), 0o755);
      }
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    type Poll = { image?: string; health?: string; weight?: string; body?: string; code?: string };
    const OK: Required<Poll> = {
      image: IMAGE,
      health: "Healthy",
      weight: "100",
      body: '{"ok":true}',
      code: "200",
    };

    /** Runs a wait script over these polls (the last one repeats) and counts the polls it made. */
    async function runWait(script: string, polls: Poll[]) {
      const run = mkdtempSync(join(dir, "run-"));
      const all = Array.from({ length: 40 }, (_, i) => ({
        ...OK,
        ...polls[Math.min(i, polls.length - 1)],
      }));
      for (const key of ["image", "health", "weight", "body", "code"] as const)
        writeFileSync(join(run, key), all.map((p) => `${p[key]}\n`).join(""));
      writeFileSync(join(run, "poll"), "0\n");
      const result = await bash(script, {
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        WAIT_POLL: join(run, "poll"),
        WAIT_IMAGE: join(run, "image"),
        WAIT_HEALTH: join(run, "health"),
        WAIT_WEIGHT: join(run, "weight"),
        WAIT_CURLS: join(run, "curls"),
        WAIT_BODY: join(run, "body"),
        WAIT_CODE: join(run, "code"),
        IMAGE,
        AZURE_RESOURCE_GROUP: "group",
      });
      let curls = "";
      try {
        curls = readFileSync(join(run, "curls"), "utf8");
      } catch {}
      return {
        ...result,
        polls: Number(readFileSync(join(run, "poll"), "utf8")),
        answers: curls.split("\n").filter((c) => c === "answer").length,
      };
    }

    /** What is wrong with a wait script, found by running it. */
    async function waitProblems(script: string): Promise<string[]> {
      const problems: string[] = [];
      if ((await runWait(script, [OK])).code !== 0) problems.push("does not pass the new image");
      const later = await runWait(script, [{ health: "Unhealthy" }, { image: "old" }, OK]);
      if (later.code !== 0 || later.polls !== 3) problems.push("does not pass once it is ready");
      const failing: [string, Poll][] = [
        ["a healthy revision on another image", { image: "ghcr.io/studiosc-dev/whenture-api:old" }],
        ["an unhealthy target", { health: "Unhealthy" }],
        ["a target with no health yet", { health: "" }],
        ["a 503", { code: "503" }],
        ['{"ok":false}', { body: '{"ok":false}' }],
        ["an extra field", { body: '{"ok":true,"x":1}' }],
        ["no answer", { code: "none" }],
        ["a healthy target with traffic still on the old revision", { weight: "0" }],
        ["a target with no traffic weight", { weight: "" }],
      ];
      for (const [name, poll] of failing) {
        const result = await runWait(script, [poll]);
        if (result.code === 0) problems.push(`passes ${name}`);
        else if (result.polls !== 30)
          problems.push(`gives up on ${name} after ${result.polls} polls`);
      }
      // Before all traffic is on the new revision, no answer is counted at all.
      const oldTraffic = await runWait(script, [{ weight: "0" }]);
      if (oldTraffic.answers !== 0)
        problems.push("counts an answer before all traffic is on the new revision");
      return problems;
    }

    const wait = () => steps.find((s) => /healthState/.test(s.run ?? ""))?.run ?? "";

    it('passes only for the new image, Healthy, with all traffic and 200 {"ok":true}, and fails after 30 polls otherwise', async () => {
      expect(await waitProblems(wait())).toEqual([]);
    });

    it("finds a wait that drops the traffic, image, health or answer check, or passes when the polls run out", async () => {
      const broken: [string, string, string][] = [
        [
          '[ "$weight" = 100 ] && ',
          "",
          "passes a healthy target with traffic still on the old revision",
        ],
        ['[ "$image" = "$IMAGE" ] && ', "", "passes a healthy revision on another image"],
        [' && [ "$health" = Healthy ]', "", "passes an unhealthy target"],
        ['if [ "$answer" = "$want" ]; then', "if true; then", "passes a 503"],
        [
          'healthily within the wait"\nexit 1',
          'healthily within the wait"\nexit 0',
          "passes an unhealthy target",
        ],
      ];
      for (const [from, to, problem] of broken) {
        expect(wait()).toContain(from);
        expect(await waitProblems(wait().replace(from, to)), problem).toContain(problem);
      }
    });
  });
});

describe("uptime.yml and backup.yml are scheduled safely", () => {
  const uptime = load("uptime.yml");
  const backup = load("backup.yml");

  it("uptime.yml passes every rule", () => {
    expect(uptimeProblems(uptime)).toEqual([]);
  });

  it("backup.yml passes every rule", () => {
    expect(backupProblems(backup)).toEqual([]);
  });

  it("uptime.yml: one cron at a fixed minute, four times a day six hours apart, and by hand", () => {
    const schedule = scheduleOf(uptime) as { cron: string }[];
    expect(schedule).toHaveLength(1);
    expect(uptimeCronProblems(schedule[0]?.cron ?? "")).toEqual([]);
    expect(Object.keys(uptime.on as object).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(onlyJob(uptime).if).toBe(GATE);
    expect(uptime.permissions).toEqual(READ_ONLY);
  });

  it("backup.yml: 17 19 * * * and by hand, in backup, from main, backup then age-check", () => {
    expect(scheduleOf(backup)).toEqual([{ cron: "17 19 * * *" }]);
    expect(onlyJob(backup).environment).toBe("backup");
    expect(onlyJob(backup).if).toBe(GATE);
    expect(backup.permissions).toEqual(READ_ONLY);
    const names = [...new Set(secretReads(backup).names)].sort();
    expect(names).toEqual([
      "BACKUP_DATABASE_URL",
      "BACKUP_S3_ACCESS_KEY_ID",
      "BACKUP_S3_BUCKET",
      "BACKUP_S3_ENDPOINT",
      "BACKUP_S3_SECRET_ACCESS_KEY",
    ]);
  });

  it("backup.yml masks the database host, its endpoint id and the user, and prints nothing else", async () => {
    const mask = (onlyJob(backup).steps ?? []).find((s) => (s.run ?? "").includes("::add-mask::"));
    const run = mask?.run ?? "";
    const password = "pw-not-in-the-log";
    const url = `postgresql://whenture_backup:${password}@ep-made-up-123456-pooler.example.test/neondb?sslmode=verify-full`;
    const result = await bash(run, { BACKUP_DATABASE_URL: url });
    expect(result.code, result.out).toBe(0);
    expect(result.out.trim().split("\n").sort()).toEqual(
      [
        "::add-mask::ep-made-up-123456",
        "::add-mask::ep-made-up-123456-pooler",
        "::add-mask::ep-made-up-123456-pooler.example.test",
        "::add-mask::whenture_backup",
      ].sort(),
    );
    expect(result.out).not.toContain(password);
    // A URL that doesn't parse, or has no user, fails without printing any of it.
    for (const bad of ["not a url with secret-part", "postgresql://only-host.example.test/db"]) {
      const failed = await bash(run, { BACKUP_DATABASE_URL: bad });
      expect(failed.code, bad).not.toBe(0);
      expect(failed.out).not.toContain("secret-part");
      expect(failed.out).not.toContain("only-host");
    }
  });

  describe("the uptime check, run against a local server", () => {
    const behaviour = {
      health: 200,
      body: '{"ok":true}',
      me: 401,
      /** Answer /healthz only after this many ms (0 answers at once). */
      healthDelay: 0,
    };
    let server: Server;
    let base = "";
    beforeAll(async () => {
      server = createServer((request, response) => {
        if (request.url === "/healthz") {
          const answer = () => {
            response.writeHead(behaviour.health, { "Content-Type": "application/json" });
            response.end(behaviour.body);
          };
          if (behaviour.healthDelay > 0) setTimeout(answer, behaviour.healthDelay);
          else answer();
        } else if (request.url === "/v1/me") {
          response.writeHead(behaviour.me, { "Content-Type": "application/json" });
          response.end(request.headers.cookie ? '{"userId":"x"}' : '{"code":"unauthenticated"}');
        } else {
          response.writeHead(404);
          response.end();
        }
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const script = () => {
      const steps = onlyJob(uptime).steps ?? [];
      return steps.find((s) => /\/healthz/.test(s.run ?? ""))?.run ?? "";
    };
    async function check(change: Partial<typeof behaviour>, limit?: number, at = base) {
      Object.assign(behaviour, { health: 200, body: '{"ok":true}', me: 401, healthDelay: 0 });
      Object.assign(behaviour, change);
      const run =
        limit === undefined
          ? script()
          : script().replaceAll("--max-time 90", `--max-time ${limit}`);
      return bash(run, { BASE_URL: at });
    }

    it('passes when /healthz gives 200 and {"ok":true} and /v1/me gives 401', async () => {
      const result = await check({});
      expect(result.code, result.out).toBe(0);
      expect((await check({}, undefined, `${base}/`)).code).toBe(0);
    });

    it("fails on any other answer, on no answer, and on a timeout", async () => {
      const failing: [string, Partial<typeof behaviour>][] = [
        ["healthz 500", { health: 500 }],
        ["healthz 503", { health: 503 }],
        ["healthz 204", { health: 204, body: "" }],
        ["healthz ok false", { body: '{"ok":false}' }],
        ["healthz extra field", { body: '{"ok":true,"x":1}' }],
        ["healthz not json", { body: "<html>waking up</html>" }],
        ["healthz two documents, ok false first", { body: '{"ok":false}\n{"ok":true}' }],
        ["healthz two documents, ok true first", { body: '{"ok":true}{"ok":true}' }],
        ["healthz empty body", { body: "" }],
        ["me 200", { me: 200 }],
        ["me 403", { me: 403 }],
        ["me 500", { me: 500 }],
      ];
      for (const [name, change] of failing) {
        expect((await check(change)).code, name).not.toBe(0);
      }
      expect(script()).toContain("--max-time 90");
      // The same limit, made short so the test does not wait 90 s.
      expect((await check({ healthDelay: 3_000 }, 1)).code, "timeout").not.toBe(0);
      expect((await check({}, undefined, "http://127.0.0.1:9")).code, "refused").not.toBe(0);
    });
  });
});

describe("each rule fails on a broken copy", () => {
  /** A fresh parsed copy with one change made. */
  function broken(name: string, change: (w: Workflow) => void): Workflow {
    const copy = load(name);
    change(copy);
    return copy;
  }
  const job = (w: Workflow) => onlyJob(w);
  const steps = (w: Workflow) => stepsOf(w);
  const setCron = (cron: string) => (w: Workflow) => {
    (w.on as { schedule: { cron: string }[] }).schedule = [{ cron }];
  };
  const inputs = (w: Workflow) =>
    (w.on as { workflow_dispatch: { inputs: Record<string, unknown> } }).workflow_dispatch.inputs;
  const pushAt = (w: Workflow) =>
    steps(w).findIndex((s) => String(s.uses).startsWith("docker/build-push-action@"));

  it("uptime cron: every 5 minutes, four hours in a row, two minutes an hour, and other wrong times", () => {
    for (const cron of [
      "*/5 * * * *",
      "41 2,3,4,5 * * *",
      "11,41 2,8,14,20 * * *",
      "0 2,8,14,20 * * *",
      "41 */6 * * *",
      "41 2,8,14 * * *",
      "41 2,8,14,20,21 * * *",
      "41 1,8,14,20 * * *",
      "41 8,14,20,26 * * *",
      "41 2,8,14,20 * * 1",
      "41 2-20/6 * * *",
    ]) {
      expect(uptimeProblems(broken("uptime.yml", setCron(cron))), cron).not.toEqual([]);
    }
    for (const cron of ["1 0,6,12,18 * * *", "59 5,11,17,23 * * *"]) {
      expect(uptimeProblems(broken("uptime.yml", setCron(cron))), cron).toEqual([]);
    }
    expect(
      uptimeProblems(
        broken("uptime.yml", (w) => {
          (w.on as { schedule: { cron: string }[] }).schedule.push({ cron: "41 5,11,17,23 * * *" });
        }),
      ),
    ).toContain("not exactly one cron");
  });

  it("no WHENTURE_LIVE gate", () => {
    for (const name of ["uptime.yml", "backup.yml"]) {
      const rules = name === "uptime.yml" ? uptimeProblems : backupProblems;
      for (const gate of [
        undefined,
        "always()",
        "vars.WHENTURE_LIVE == 'false'",
        "github.event_name == 'schedule'",
      ]) {
        const copy = broken(name, (w) => {
          if (gate === undefined) delete job(w).if;
          else job(w).if = gate;
        });
        expect(rules(copy), `${name} ${gate}`).toContain(
          `job ${name === "uptime.yml" ? "check" : "backup"} is not gated on WHENTURE_LIVE`,
        );
      }
    }
  });

  const addSecret = (secret: string) => (w: Workflow) => {
    const step = steps(w)[steps(w).length - 1] as Step;
    step.env = { ...step.env, EXTRA: `\${{ ${secret} }}` };
  };

  it("a secrets. reference in uptime.yml", () => {
    for (const secret of ["secrets.TOKEN", "secrets.GITHUB_TOKEN", "secrets.BACKUP_S3_BUCKET"])
      expect(uptimeProblems(broken("uptime.yml", addSecret(secret))), secret).toContain(
        "reads a secret",
      );
    // Expressions ignore case, so these are secrets too.
    for (const secret of ["toJSON(secrets)", "Secrets.EXTRA", "SECRETS.X", "toJSON(Secrets)"])
      expect(uptimeProblems(broken("uptime.yml", addSecret(secret))), secret).toContain(
        "reads a secret",
      );
  });

  it("a non-BACKUP_* secret in backup.yml", () => {
    for (const name of ["OWNER_DATABASE_URL", "GITHUB_TOKEN", "AZURE_CLIENT_ID", "XBACKUP_KEY"])
      expect(backupProblems(broken("backup.yml", addSecret(`secrets.${name}`))), name).toContain(
        `reads the secret ${name}`,
      );
    // Expressions ignore case, so these are secrets too.
    for (const [secret, name] of [
      ["Secrets.EXTRA", "EXTRA"],
      ["SECRETS.X", "X"],
      ["secrets.owner_database_url", "OWNER_DATABASE_URL"],
    ])
      expect(backupProblems(broken("backup.yml", addSecret(secret ?? ""))), secret).toContain(
        `reads the secret ${name}`,
      );
    for (const secret of ["toJSON(secrets)", "secrets['BACKUP_S3_BUCKET']", "toJSON(SECRETS)"])
      expect(backupProblems(broken("backup.yml", addSecret(secret))), secret).toContain(
        "secrets read without a plain name",
      );
  });

  it("a secret outside the four allowed names in deploy.yml", () => {
    for (const name of ["AZURE_CLIENT_SECRET", "AZURE_RESOURCE_GROUP", "BACKUP_DATABASE_URL"])
      expect(deployProblems(broken("deploy.yml", addSecret(`secrets.${name}`))), name).toContain(
        `reads the secret ${name}`,
      );
    // Expressions ignore case, so these are secrets too.
    for (const [secret, name] of [
      ["Secrets.EXTRA", "EXTRA"],
      ["SECRETS.X", "X"],
      ["secrets.azure_client_secret", "AZURE_CLIENT_SECRET"],
    ])
      expect(deployProblems(broken("deploy.yml", addSecret(secret ?? ""))), secret).toContain(
        `reads the secret ${name}`,
      );
    for (const secret of ["toJSON(secrets)", "secrets['AZURE_CLIENT_ID']", "Secrets['X']"])
      expect(deployProblems(broken("deploy.yml", addSecret(secret))), secret).toContain(
        "secrets read without a plain name",
      );
    // Each Azure id read as a variable instead, which the public run logs would show.
    for (const id of ["AZURE_CLIENT_ID", "AZURE_TENANT_ID", "AZURE_SUBSCRIPTION_ID"]) {
      const asVariable = broken("deploy.yml", (w) => {
        const login = steps(w).find((s) => /\baz login\b/.test(s.run ?? ""));
        if (login) login.env = { ...login.env, [id]: `\${{ vars.${id} }}` };
      });
      const problems = deployProblems(asVariable);
      expect(problems, id).toContain(`${id} comes from vars`);
      expect(problems, id).toContain(`${id} does not come from secrets`);
      // Read as both is still read as a variable, in any case.
      for (const context of ["vars", "Vars", "VARS"])
        expect(deployProblems(broken("deploy.yml", addSecret(`${context}.${id}`))), id).toContain(
          `${id} comes from vars`,
        );
    }
    const groupAsSecret = broken("deploy.yml", (w) => {
      onlyJob(w).env = {
        ...onlyJob(w).env,
        AZURE_RESOURCE_GROUP: `\${{ secrets.AZURE_RESOURCE_GROUP }}`,
      };
    });
    expect(deployProblems(groupAsSecret)).toContain("the resource group does not come from vars");
  });

  it("an extra permission", () => {
    const extra = (w: Workflow) => {
      w.permissions = { ...(w.permissions as object), actions: "write" };
    };
    expect(uptimeProblems(broken("uptime.yml", extra))).toContain(
      "top-level permissions are not exact",
    );
    expect(backupProblems(broken("backup.yml", extra))).toContain(
      "top-level permissions are not exact",
    );
    expect(deployProblems(broken("deploy.yml", extra))).toContain(
      "top-level permissions are not exact",
    );
    const jobExtra = (w: Workflow) => {
      job(w).permissions = { ...DEPLOY_PERMISSIONS, contents: "write" };
    };
    expect(deployProblems(broken("deploy.yml", jobExtra))).toContain(
      "the job's permissions are not exact",
    );
    expect(uptimeProblems(broken("uptime.yml", jobExtra))).toContain(
      "job check permissions are not exact",
    );
    expect(
      deployProblems(
        broken("deploy.yml", (w) => {
          delete job(w).permissions;
        }),
      ),
    ).toContain("the job's permissions are not exact");
  });

  it("a latest tag", () => {
    const tag = (tags: unknown) => (w: Workflow) => {
      const push = steps(w)[pushAt(w)] as Step;
      push.with = { ...push.with, tags };
    };
    for (const tags of [
      "ghcr.io/studiosc-dev/whenture-api:latest",
      `${TAG},ghcr.io/studiosc-dev/whenture-api:latest`,
      [TAG, "ghcr.io/studiosc-dev/whenture-api:latest"],
    ]) {
      expect(deployProblems(broken("deploy.yml", tag(tags))), String(tags)).toContain(
        "a latest tag",
      );
    }
    expect(
      deployProblems(
        broken("deploy.yml", (w) => {
          steps(w).splice(pushAt(w) + 1, 0, {
            name: "Push latest",
            if: NOT_IMAGE_ONLY,
            run: 'docker tag "$IMAGE" ghcr.io/studiosc-dev/whenture-api:main\ndocker push ghcr.io/studiosc-dev/whenture-api:main',
          });
        }),
      ),
    ).toContain("step Push latest pushes or tags by hand");
    expect(
      deployProblems(broken("deploy.yml", tag("ghcr.io/studiosc-dev/whenture-api:main"))),
    ).toContain("the pushed tag is not the commit SHA tag alone");
  });

  it("update before migrate", () => {
    const copy = broken("deploy.yml", (w) => {
      const all = steps(w);
      const migrate = all.findIndex((s) => /job start/.test(s.run ?? ""));
      const update = all.findIndex((s) =>
        /az containerapp update --name whenture-api/.test(s.run ?? ""),
      );
      const [a, b] = [all[migrate] as Step, all[update] as Step];
      all[migrate] = b;
      all[update] = a;
    });
    expect(deployProblems(copy)).toContain("the app is updated before the migration");
    const inside = broken("deploy.yml", (w) => {
      const all = steps(w);
      const migrate = all.find((s) => /job start/.test(s.run ?? "")) as Step;
      const update = all.findIndex((s) =>
        /az containerapp update --name whenture-api/.test(s.run ?? ""),
      );
      migrate.run = (migrate.run ?? "").replace(
        "execution=$(az containerapp job start",
        `${all[update]?.run ?? ""}execution=$(az containerapp job start`,
      );
      all.splice(update, 1);
    });
    expect(deployProblems(inside)).toEqual(
      expect.arrayContaining([
        "the app is updated before the migration",
        "the migration step updates the app",
      ]),
    );
    const always = broken("deploy.yml", (w) => {
      const update = steps(w).find((s) => /az containerapp update --name/.test(s.run ?? ""));
      if (update) update.if = `\${{ always() && !inputs.image_only }}`;
    });
    expect(deployProblems(always)).toContain(
      "step Point the app at the new image after the push runs with image_only",
    );
    const keepGoing = broken("deploy.yml", (w) => {
      const migrate = steps(w).find((s) => /job start/.test(s.run ?? ""));
      if (migrate) migrate["continue-on-error"] = true;
    });
    expect(deployProblems(keepGoing)).toContain(
      "step Run the migration on the new image and wait for it continues on error",
    );
    const noWait = broken("deploy.yml", (w) => {
      const migrate = steps(w).find((s) => /job start/.test(s.run ?? ""));
      if (migrate) migrate.run = (migrate.run ?? "").split('echo "migration execution')[0] ?? "";
    });
    expect(deployProblems(noWait)).toContain("the migration's execution is not waited for");
  });

  it("a step after the push with image_only", () => {
    const ungated = broken("deploy.yml", (w) => {
      const login = steps(w).find((s) => /\baz login\b/.test(s.run ?? ""));
      if (login) delete login.if;
    });
    expect(deployProblems(ungated)).toContain(
      "step Sign in to Azure with the OpenID Connect token after the push runs with image_only",
    );
    const added = broken("deploy.yml", (w) => {
      steps(w).push({ name: "Extra", run: "echo extra" });
    });
    expect(deployProblems(added)).toContain("step Extra after the push runs with image_only");
    const weaker = broken("deploy.yml", (w) => {
      const wait = steps(w)[steps(w).length - 1] as Step;
      wait.if = `\${{ inputs.image_only == false || true }}`;
    });
    expect(deployProblems(weaker)).not.toEqual([]);
  });

  it("an image_only input that is a string, defaults to true, or has a second input beside it", () => {
    const string = broken("deploy.yml", (w) => {
      inputs(w).image_only = { description: "x", type: "string", default: "false" };
    });
    expect(deployProblems(string)).toContain("image_only is not a boolean");
    expect(deployProblems(string)).toContain("image_only does not default to false");
    const defaultTrue = broken("deploy.yml", (w) => {
      inputs(w).image_only = { description: "x", type: "boolean", default: true };
    });
    expect(deployProblems(defaultTrue)).toContain("image_only does not default to false");
    const second = broken("deploy.yml", (w) => {
      inputs(w).ref = { description: "x", type: "string", default: "main" };
    });
    expect(deployProblems(second)).toContain("the inputs are not exactly image_only");
    const push = broken("deploy.yml", (w) => {
      w.on = { ...(w.on as object), push: { branches: ["main"] } };
    });
    expect(deployProblems(push)).toContain("triggers are not only workflow_dispatch");
  });

  it("an outside action", () => {
    const outside = (uses: string) => (w: Workflow) => {
      steps(w).splice(1, 0, { uses });
    };
    for (const uses of [
      "azure/login@v2",
      "docker/login-action@v3",
      "someone/actions-checkout@v4",
      "./.github/actions/local",
      "docker://alpine:3",
    ]) {
      expect(backupProblems(broken("backup.yml", outside(uses))), uses).toContain(
        `outside action ${uses}`,
      );
      expect(uptimeProblems(broken("uptime.yml", outside(uses))), uses).toContain(
        `outside action ${uses}`,
      );
    }
    // In deploy, after the push, so only the action rule decides.
    const late = broken("deploy.yml", (w) => {
      steps(w).push({ uses: "azure/login@v2", if: NOT_IMAGE_ONLY });
    });
    expect(deployProblems(late)).toContain("outside action azure/login@v2");
    for (const uses of ["actions/cache@v4", "github/codeql-action/init@v3", "jdx/mise-action@v2"]) {
      expect(outsideActions({ jobs: { j: { steps: [{ uses }] } } }), uses).toEqual([]);
    }
  });

  it("the other deploy rules: environment, ref guard, concurrency, Azure sign-in, ids, Dockerfile", () => {
    const cases: [string, (w: Workflow) => void, string][] = [
      [
        "no environment",
        (w) => {
          delete job(w).environment;
        },
        "the job is not in the environment production",
      ],
      [
        "ref guard gone",
        (w) => {
          steps(w).shift();
        },
        "the first step does not refuse a ref other than main",
      ],
      [
        "no run name for the kind of run",
        (w) => {
          delete w["run-name"];
        },
        "the run name does not say image only or full",
      ],
      [
        "REF a constant main ref, with the real ref in a decoy",
        (w) => {
          const guard = steps(w)[0] as Step;
          guard.env = { REF: "refs/heads/main", DECOY: `\${{ github.ref }}` };
        },
        "the first step does not refuse a ref other than main",
      ],
      [
        "cancels a running deploy",
        (w) => {
          w.concurrency = { group: "deploy", "cancel-in-progress": true };
        },
        "concurrency is not set with cancel-in-progress false",
      ],
      [
        "no concurrency",
        (w) => {
          delete w.concurrency;
        },
        "concurrency is not set with cancel-in-progress false",
      ],
      [
        "password sign-in",
        (w) => {
          const login = steps(w).find((s) => /\baz login\b/.test(s.run ?? ""));
          if (login)
            login.run = `${login.run}\naz login --service-principal -u x -p "$PASSWORD" --tenant t`;
        },
        "the Azure sign-in passes a password or secret",
      ],
      [
        "secret argument",
        (w) => {
          const login = steps(w).find((s) => /\baz login\b/.test(s.run ?? ""));
          if (login)
            login.run = (login.run ?? "").replace("--output none", '--password "$P" --output none');
        },
        "the Azure sign-in passes a password or secret",
      ],
      [
        "id in the file",
        (w) => {
          const login = steps(w).find((s) => /\baz login\b/.test(s.run ?? ""));
          if (login)
            login.env = { ...login.env, AZURE_TENANT_ID: "00000000-1111-2222-3333-444444444444" };
        },
        "an id is written in the workflow",
      ],
      [
        "another Dockerfile",
        (w) => {
          const push = steps(w)[pushAt(w)] as Step;
          push.with = { ...push.with, file: "apps/scraper/Dockerfile" };
        },
        "not built with apps/api/Dockerfile",
      ],
      [
        "not pushed",
        (w) => {
          const push = steps(w)[pushAt(w)] as Step;
          push.with = { ...push.with, push: false };
        },
        "the build does not push",
      ],
      [
        "job set to another image",
        (w) => {
          const migrate = steps(w).find((s) => /job start/.test(s.run ?? ""));
          if (migrate)
            migrate.run = (migrate.run ?? "").replace('--image "$IMAGE"', "--image other:1");
        },
        "whenture-migrate is not set to the pushed image before it starts",
      ],
      [
        "app set to another image",
        (w) => {
          const update = steps(w).find((s) => /az containerapp update --name/.test(s.run ?? ""));
          if (update)
            update.run = (update.run ?? "").replace('--image "$IMAGE"', "--image other:1");
        },
        "whenture-api is not set to the pushed image",
      ],
      [
        "no health wait",
        (w) => {
          steps(w).pop();
        },
        "no wait for a healthy revision after the update",
      ],
    ];
    for (const [name, change, problem] of cases) {
      expect(deployProblems(broken("deploy.yml", change)), name).toContain(problem);
    }
  });

  it("the other uptime and backup rules", () => {
    const uptimeCases: [(w: Workflow) => void, string][] = [
      [
        (w) => {
          job(w).environment = "production";
        },
        "job check has an environment",
      ],
      [
        (w) => {
          const step = steps(w)[0] as Step;
          step.env = { BASE_URL: `\${{ inputs.base_url }}` };
        },
        "a scheduled run does not use the real address",
      ],
      [
        (w) => {
          const step = steps(w)[0] as Step;
          step.run = (step.run ?? "").replace(/--max-time 90/, "--max-time 300");
        },
        "a request is not limited to 90 s",
      ],
      [
        (w) => {
          const step = steps(w)[0] as Step;
          step.run = (step.run ?? "").replace(
            '"$base/healthz"',
            `"\${{ inputs.base_url }}/healthz"`,
          );
        },
        "the check puts an expression in its script",
      ],
      [
        (w) => {
          inputs(w).base_url = { type: "string", default: "https://example.invalid" };
        },
        "base_url does not default to the real address",
      ],
      [
        (w) => {
          const step = steps(w)[0] as Step;
          step.run = (step.run ?? "").replace(
            `jq -se 'length == 1 and .[0] == {"ok": true}'`,
            `jq -e '. == {"ok": true}'`,
          );
        },
        'the check does not insist on one document, {"ok":true}',
      ],
    ];
    for (const [change, problem] of uptimeCases) {
      expect(uptimeProblems(broken("uptime.yml", change)), problem).toContain(problem);
    }
    const backupCases: [(w: Workflow) => void, string][] = [
      [setCron("0 19 * * *"), "the schedule is not 17 19 * * *"],
      [
        (w) => {
          job(w).environment = "production";
        },
        "the job is not in the environment backup",
      ],
      [
        (w) => {
          const checkout = steps(w)[0] as Step;
          checkout.with = {};
        },
        "does not check out main",
      ],
      [
        (w) => {
          const at = steps(w).findIndex((s) => s.run === "pnpm --filter @whenture/backup backup");
          const step = steps(w)[at] as Step;
          step.env = { ...step.env, PG_DUMP_BIN: "pg_dump" };
        },
        "backup does not use the pg18 wrapper",
      ],
      [
        (w) => {
          const all = steps(w);
          w.jobs = {
            backup: { ...job(w), steps: all.filter((s) => !(s.run ?? "").includes("age-check")) },
          };
        },
        "age-check does not run after backup",
      ],
      [
        (w) => {
          const step = steps(w).find((s) => s.run === "pnpm --filter @whenture/backup age-check");
          if (step) step.if = "success() && github.event_name == 'schedule'";
        },
        "step The newest verified backup is recent has a condition",
      ],
      [
        (w) => {
          w.jobs = {
            backup: {
              ...job(w),
              steps: steps(w).filter((s) => !(s.run ?? "").includes("::add-mask::")),
            },
          };
        },
        "the database host and user are not masked before the backup",
      ],
      [
        (w) => {
          const all = steps(w);
          const mask = all.find((s) => (s.run ?? "").includes("::add-mask::")) as Step;
          w.jobs = { backup: { ...job(w), steps: [...all.filter((s) => s !== mask), mask] } };
        },
        "the database host and user are not masked before the backup",
      ],
      [
        (w) => {
          const mask = steps(w).find((s) => (s.run ?? "").includes("::add-mask::")) as Step;
          mask.run = (mask.run ?? "").replaceAll("url.hostname", "url.host");
        },
        "the database host and user are not masked before the backup",
      ],
      [
        (w) => {
          const mask = steps(w).find((s) => (s.run ?? "").includes("::add-mask::")) as Step;
          mask.run = `set -x\n${mask.run ?? ""}`;
        },
        "a step traces its commands",
      ],
    ];
    for (const [change, problem] of backupCases) {
      expect(backupProblems(broken("backup.yml", change)), problem).toContain(problem);
    }
  });
});
