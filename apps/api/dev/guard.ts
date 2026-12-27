/** Why a dev command must not run here, or null when `WHENTURE_ENV` is exactly `dev`. */
export function devRefusal(env: Readonly<Record<string, string | undefined>>): string | null {
  return env.WHENTURE_ENV === "dev" ? null : "WHENTURE_ENV must be set to dev";
}

/** The command's arguments without the `--` pnpm may pass through. */
export function commandArgs(argv: readonly string[]): string[] {
  return argv.filter((arg, i) => !(arg === "--" && i === 0));
}
