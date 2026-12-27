import { parseArgs } from "node:util";
import { loadEnv, z } from "@whenture/config/env";
import { ownerClient } from "../src/setup.ts";
import { devApiRefusal, ownerDatabaseUrl } from "./env.ts";

/** The issuer the local dev issuer signs tokens with; db:dev-api links the dev user to it. */
const DEFAULT_ISSUER = "https://dev.whenture.local";
const LOGIN = "api_dev";

function fail(message: string): never {
  console.error(`db:dev-api: ${message}`);
  process.exit(1);
}

const url = ownerDatabaseUrl();
const refusal = devApiRefusal(url, process.env);
if (refusal) fail(refusal);

const { values } = parseArgs({
  options: { subject: { type: "string" }, issuer: { type: "string", default: DEFAULT_ISSUER } },
});
const subject = values.subject?.trim();
if (!subject) fail("--subject <subject> is required");
const issuer = values.issuer?.trim() || DEFAULT_ISSUER;

const { API_DEV_PASSWORD: password } = loadEnv(z.object({ API_DEV_PASSWORD: z.string().min(1) }), {
  env: process.env,
});

const sql = ownerClient(url);
try {
  const [role] = await sql<{ exists: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'whenture_api') AS exists`;
  if (!role?.exists) fail("role whenture_api not found: run db:roles first");

  // CREATE/ALTER ROLE cannot take bind parameters, so the literal is quoted by format(%L).
  const [login] = await sql<{ exists: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${LOGIN}) AS exists`;
  const [stmt] = await sql<{ text: string }[]>`
    SELECT format(${login?.exists ? "ALTER ROLE %I LOGIN PASSWORD %L" : "CREATE ROLE %I LOGIN PASSWORD %L"}::text, ${LOGIN}::text, ${password}::text) AS text`;
  await sql.unsafe(stmt?.text ?? "");
  await sql.unsafe(`GRANT whenture_api TO ${LOGIN}`);

  await sql.begin(async (tx) => {
    const [existing] = await tx<{ id: string }[]>`
      SELECT id FROM app.user_identity WHERE issuer = ${issuer} AND subject = ${subject}`;
    if (existing) return;
    const [user] = await tx<{ id: string }[]>`INSERT INTO app.app_user DEFAULT VALUES RETURNING id`;
    await tx`INSERT INTO app.user_identity (user_id, issuer, subject) VALUES (${user?.id ?? ""}, ${issuer}, ${subject})`;
  });
} finally {
  await sql.end();
}
console.log(`dev API login ${LOGIN} and user for ${issuer} / ${subject} are in place`);
