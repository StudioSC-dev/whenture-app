import { type ZodType, z } from "zod";

export type EnvOptions = {
  env?: Record<string, string | undefined>;
  exit?: (code: number) => never;
  log?: (message: string) => void;
};

/**
 * Validates an environment against a zod schema at startup. On a missing or
 * bad variable it logs one line per variable and exits with code 1.
 */
export function loadEnv<T>(schema: ZodType<T>, options: EnvOptions = {}): T {
  const env = options.env ?? process.env;
  const log = options.log ?? ((message: string) => console.error(message));
  const exit = options.exit ?? ((code: number) => process.exit(code));

  const result = schema.safeParse(env);
  if (result.success) return result.data;

  const lines = result.error.issues.map((issue) => {
    const name = issue.path.length > 0 ? issue.path.join(".") : "(environment)";
    const missing = issue.code === "invalid_type" && env[String(issue.path[0])] === undefined;
    return `  ${name}: ${missing ? "missing" : issue.message}`;
  });
  log(`Invalid environment:\n${lines.join("\n")}`);
  return exit(1);
}

export { z };
