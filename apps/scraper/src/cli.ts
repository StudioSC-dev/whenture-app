import { parseArgs } from "node:util";
import { captureCliNames, sourceIdFromCliName } from "./sources/registry.ts";
import type { CaptureQuery, SourceId } from "./sources/types.ts";

export const USAGE = `Usage:
  main.ts run
      Scheduler and runner loop (the home server service).
  main.ts capture <source> --from <IATA> --to <IATA> --depart <yyyy-mm-dd> [--return <yyyy-mm-dd>] [--q-extra <words>] [--headed]
      One search; saves every response through the BlobStore under capture/<source>/<timestamp>/.
      Sources: ${captureCliNames().join(", ") || "none"}. Without --return the search is one way.
      --q-extra appends words to the plain-language search (for exploring, e.g. "business class").
      Exit codes: 0 saved, 1 failed, 2 bad arguments, 3 saved but blocked (consent wall, block page or CAPTCHA).

Environment: BLOB_STORE (fs), BLOB_FS_ROOT; run also needs DATABASE_URL and SCRAPER_*.`;

export type Command =
  | { kind: "help" }
  | { kind: "run" }
  | { kind: "capture"; source: SourceId; query: CaptureQuery; headed: boolean }
  | { kind: "error"; message: string };

const IATA = /^[A-Z]{3}$/;

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function parseCapture(args: string[]): Command {
  let parsed: ReturnType<typeof parseCaptureArgs>;
  try {
    parsed = parseCaptureArgs(args);
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1 || positionals[0] === undefined) {
    return { kind: "error", message: "capture takes exactly one source, e.g. google-flights" };
  }
  const source = sourceIdFromCliName(positionals[0]);
  if (source === undefined) {
    return {
      kind: "error",
      message: `unknown source "${positionals[0]}" (known: ${captureCliNames().join(", ") || "none"})`,
    };
  }
  const from = values.from?.toUpperCase();
  const to = values.to?.toUpperCase();
  if (from === undefined || !IATA.test(from)) {
    return { kind: "error", message: "--from must be a 3-letter airport code" };
  }
  if (to === undefined || !IATA.test(to)) {
    return { kind: "error", message: "--to must be a 3-letter airport code" };
  }
  if (from === to) return { kind: "error", message: "--from and --to must differ" };
  if (values.depart === undefined || !isCalendarDate(values.depart)) {
    return { kind: "error", message: "--depart must be a date, yyyy-mm-dd" };
  }
  const ret = values.return ?? null;
  if (ret !== null && !isCalendarDate(ret)) {
    return { kind: "error", message: "--return must be a date, yyyy-mm-dd" };
  }
  if (ret !== null && ret < values.depart) {
    return { kind: "error", message: "--return must not be before --depart" };
  }
  const query: CaptureQuery = { from, to, depart: values.depart, return: ret };
  const extra = values["q-extra"]?.trim();
  if (extra !== undefined && extra !== "") query.qExtra = extra;
  return { kind: "capture", source, query, headed: values.headed ?? false };
}

function parseCaptureArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      from: { type: "string" },
      to: { type: "string" },
      depart: { type: "string" },
      return: { type: "string" },
      headed: { type: "boolean" },
      "q-extra": { type: "string" },
    },
  });
}

/** Pure: command-line arguments (without `node main.ts`) to a command or a usage error. */
export function parseCommand(argv: readonly string[]): Command {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    return { kind: "help" };
  }
  // `pnpm capture -- ...` may pass the separator through.
  if (command === "capture") return parseCapture(rest[0] === "--" ? rest.slice(1) : rest);
  if (command === "run") {
    return rest.length === 0
      ? { kind: "run" }
      : { kind: "error", message: `run takes no arguments (got: ${rest.join(" ")})` };
  }
  return { kind: "error", message: `unknown command "${command}"` };
}
