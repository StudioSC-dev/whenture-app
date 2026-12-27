import { spawn } from "node:child_process";
import type { Env } from "./env.ts";

/** The connection settings a PostgreSQL client tool reads from its environment. */
export function pgEnv(connectionUrl: string): Record<string, string> {
  const url = new URL(connectionUrl);
  const out: Record<string, string> = {
    PGHOST: url.hostname.replace(/^\[|\]$/g, ""),
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, "")),
    PGCONNECT_TIMEOUT: "15",
  };
  const sslmode = url.searchParams.get("sslmode");
  if (sslmode) out.PGSSLMODE = sslmode;
  return out;
}

export const LIBPQ_NAMES = new Set([
  "PGHOST",
  "PGPORT",
  "PGUSER",
  "PGPASSWORD",
  "PGDATABASE",
  "PGSSLMODE",
  "PGCONNECT_TIMEOUT",
  "PGSERVICE",
  "PGPASSFILE",
  "PGOPTIONS",
]);

/** The environment for a child process: ours, minus this program's own secrets, plus `extra`. */
export function childEnv(
  extra: Record<string, string>,
  base: Env = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (/^(BACKUP_|RESTORE_)/.test(name) || /DATABASE_URL$/.test(name) || LIBPQ_NAMES.has(name))
      continue;
    out[name] = value;
  }
  return { ...out, ...extra };
}

export type RunResult = { code: number | null; stderr: string };

const STDERR_LIMIT = 4000;

/**
 * Runs a program to the end. `stdoutFd` sends its output to an open file; `stdin` is written to it.
 * Only the last few KB of stderr are kept. Resolves with the exit code; rejects if it cannot start.
 */
export function runProgram(
  program: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    cwd?: string;
    stdoutFd?: number;
    stdin?: Uint8Array;
  },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, [...args], {
      env: options.env,
      cwd: options.cwd,
      stdio: [
        options.stdin ? "pipe" : "ignore",
        options.stdoutFd !== undefined ? options.stdoutFd : "ignore",
        "pipe",
      ],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_LIMIT);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr: stderr.trim() }));
    if (options.stdin && child.stdin) {
      // The tool may exit early on an error and close the pipe; its exit code tells the story
      child.stdin.on("error", () => {});
      child.stdin.end(options.stdin);
    }
  });
}
