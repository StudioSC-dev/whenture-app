import { parseArgs } from "node:util";
import { commandArgs, devRefusal } from "./guard.ts";
import { DEFAULT_TTL, DEV_DIR, signDevToken } from "./issuer.ts";

const USAGE = "usage: dev:token --sub <subject> [--email <email>] [--ttl 15m]";

function fail(message: string): never {
  console.error(`dev:token: ${message}`);
  process.exit(1);
}

const refusal = devRefusal(process.env);
if (refusal) fail(refusal);

let values: { sub?: string | undefined; email?: string | undefined; ttl?: string | undefined };
try {
  ({ values } = parseArgs({
    args: commandArgs(process.argv.slice(2)),
    options: {
      sub: { type: "string" },
      email: { type: "string" },
      ttl: { type: "string", default: DEFAULT_TTL },
    },
  }));
} catch (error) {
  fail(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
}

const subject = values.sub?.trim();
if (!subject) fail(`--sub <subject> is required\n${USAGE}`);

try {
  console.log(await signDevToken({ dir: DEV_DIR, subject, email: values.email, ttl: values.ttl }));
} catch (error) {
  const code = (error as { code?: unknown }).code;
  if (code === "ENOENT") fail("no key pair found: run dev:keys first");
  fail(error instanceof Error ? error.message : String(error));
}
