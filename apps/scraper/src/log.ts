/** One structured line per event. Never pass names, emails or exact locations in `fields`. */
export type Logger = (msg: string, fields?: Record<string, unknown>) => void;

/** JSON lines on stdout (the container log), the same shape as LogNotifier's alerts. */
export function jsonLogger(
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  now: () => Date = () => new Date(),
): Logger {
  return (msg, fields = {}) => {
    write(JSON.stringify({ type: "log", at: now().toISOString(), msg, ...fields }));
  };
}

export const silentLogger: Logger = () => {};

/** Message of an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
