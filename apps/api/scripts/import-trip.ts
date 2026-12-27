import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createDb } from "@whenture/db";
import { z } from "zod";
import { importTrip } from "../src/import/run.ts";
import { IMPORT_SOURCES, type TripImportSource } from "../src/import/sources.ts";
import { ProblemError } from "../src/problem.ts";

/*
 * pnpm --filter @whenture/api import-trip --source <name> --file <path> --user <app_user id>
 *
 * Parses the file with the named source, then creates the trip and applies its changes for the
 * user in one transaction, as the API login (`API_DATABASE_URL`). Prints `applied <tripId>` or
 * `replayed <tripId>` and exits 0. Any error prints one line, writes nothing and exits 1.
 */

const USAGE = "usage: import-trip --source <name> --file <path> --user <app_user id>";

export interface ImportTripIo {
  env: Record<string, string | undefined>;
  sources: ReadonlyMap<string, TripImportSource>;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** One line: the problem's title and detail, or the error's message. */
function oneLine(error: unknown): string {
  const text =
    error instanceof ProblemError
      ? `${error.code}${error.detail === undefined ? "" : `: ${error.detail}`}`
      : error instanceof Error
        ? error.message
        : String(error);
  return text.replace(/\s+/g, " ").trim();
}

/** Runs the command; resolves with the exit code. */
export async function runImportTrip(argv: string[], io: ImportTripIo): Promise<number> {
  let values: { source?: string; file?: string; user?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { source: { type: "string" }, file: { type: "string" }, user: { type: "string" } },
      strict: true,
    }));
  } catch (error) {
    io.err(`error: ${oneLine(error)}. ${USAGE}`);
    return 1;
  }
  if (values.source === undefined || values.file === undefined || values.user === undefined) {
    io.err(`error: ${USAGE}`);
    return 1;
  }
  const url = z
    .string()
    .regex(/^postgres(ql)?:\/\//)
    .safeParse(io.env.API_DATABASE_URL);
  if (!url.success) {
    io.err("error: API_DATABASE_URL must be the postgres:// URL of a whenture_api login");
    return 1;
  }
  if (!io.sources.has(values.source)) {
    const names = [...io.sources.keys()].sort();
    io.err(
      `error: unknown source "${values.source}". Registered sources: ${names.length === 0 ? "none" : names.join(", ")}`,
    );
    return 1;
  }

  const db = createDb(url.data, { role: "api", max: 1 });
  try {
    const file = new Uint8Array(await readFile(values.file));
    const result = await importTrip(db, io.sources, {
      source: values.source,
      file,
      userId: values.user,
    });
    io.out(`${result.outcome} ${result.tripId}`);
    return 0;
  } catch (error) {
    io.err(`error: ${oneLine(error)}`);
    return 1;
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  process.exitCode = await runImportTrip(process.argv.slice(2), {
    env: process.env,
    sources: IMPORT_SOURCES,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}
