type Step = {
  name?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  "continue-on-error"?: boolean;
};
type Workflow = {
  on?: unknown;
  env?: Record<string, string>;
  jobs?: Record<
    string,
    {
      if?: string;
      "runs-on"?: unknown;
      env?: Record<string, string>;
      "continue-on-error"?: boolean;
      steps?: Step[];
    }
  >;
};

/** The workflow_dispatch trigger as written: present, so a run can be started by hand. */
function triggersOnDispatch(triggers: unknown): boolean {
  if (triggers === "workflow_dispatch") return true;
  if (Array.isArray(triggers)) return triggers.includes("workflow_dispatch");
  return typeof triggers === "object" && triggers !== null && "workflow_dispatch" in triggers;
}

/** The pull_request trigger as written: unfiltered, or filtered to types that include opened and synchronize. */
function triggersOnPullRequest(triggers: unknown): boolean {
  if (triggers === "pull_request") return true;
  if (Array.isArray(triggers)) return triggers.includes("pull_request");
  if (typeof triggers !== "object" || triggers === null || !("pull_request" in triggers))
    return false;
  const config = (triggers as { pull_request: unknown }).pull_request;
  if (config === null || config === undefined) return true;
  const types = (config as { types?: unknown }).types;
  if (types === undefined) return true;
  return Array.isArray(types) && types.includes("opened") && types.includes("synchronize");
}

/** The one step that may carry a condition: removing the Postgres container whatever happened. */
const CLEANUP_IF = "always()";

/**
 * The web job must not be skippable on pull requests, and must run when the workflow is started
 * by hand: the workflow triggers on pull_request and workflow_dispatch, the job has no condition
 * and runs on GitHub's `ubuntu-latest`, no step can be skipped or have its failure ignored (only the
 * cleanup step runs `if: always()`), there is exactly one unit test step, and nothing restores the
 * retired diff guard (a WEB_DIFF_GUARD variable or a merge base step).
 */
export function webJobProblems(workflow: Workflow): string[] {
  const problems: string[] = [];
  if (!triggersOnPullRequest(workflow.on))
    problems.push("the workflow does not trigger on pull_request");
  if (!triggersOnDispatch(workflow.on))
    problems.push("the workflow does not trigger on workflow_dispatch");
  const web = workflow.jobs?.web;
  if (!web) return [...problems, "no web job"];
  if (web.if !== undefined)
    problems.push(`the web job has a condition that can skip it: ${web.if}`);
  if (web["runs-on"] !== "ubuntu-latest")
    problems.push(`the web job does not run on ubuntu-latest: ${JSON.stringify(web["runs-on"])}`);
  if (web["continue-on-error"] !== undefined) problems.push("the web job has continue-on-error");
  const steps = web.steps ?? [];
  for (const step of steps) {
    const name = step.name ?? step.run ?? "a step";
    if (step.if !== undefined && step.if !== CLEANUP_IF)
      problems.push(`${name} has a condition: ${step.if}`);
    if (step["continue-on-error"] !== undefined) problems.push(`${name} has continue-on-error`);
  }
  const unit = steps.filter((s) => s.run === "pnpm --filter @whenture/web test");
  if (unit.length !== 1) problems.push("expected exactly one web unit test step");
  const guarded = [workflow.env, web.env, ...steps.map((s) => s.env)].some(
    (env) => env !== undefined && "WEB_DIFF_GUARD" in env,
  );
  if (guarded) problems.push("WEB_DIFF_GUARD is back");
  if (steps.some((s) => /\bgit\s+merge-base\b/.test(s.run ?? "")))
    problems.push("a merge base step is back");
  return problems;
}

type ComposeJob = { steps?: Step[] };

/**
 * The compose job validates the dev compose file and nothing else: exactly one command runs
 * `docker compose`, and it is `docker compose -f infra/compose/dev.yml config --quiet`.
 */
export function composeJobProblems(job: ComposeJob | undefined): string[] {
  if (!job) return ["no compose job"];
  const problems: string[] = [];
  const commands = (job.steps ?? []).flatMap((s) =>
    (s.run ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /\bdocker[\s-]compose\b/.test(line)),
  );
  if (commands.length === 0) problems.push("the compose job validates no compose file");
  for (const command of commands) {
    if (command !== "docker compose -f infra/compose/dev.yml config --quiet")
      problems.push(`the compose job runs another compose command: ${command}`);
  }
  if (commands.length > 1) problems.push("the compose job validates more than one compose file");
  return problems;
}
