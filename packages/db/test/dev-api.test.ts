import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { connect } from "./helpers.ts";

const run = promisify(execFile);
const owner = connect("ownerUrl");
const packageRoot = new URL("../", import.meta.url);

const ISSUER = "https://dev.whenture.local";
const SUBJECT = "dev-api-test-subject";
const PASSWORD = "throwaway-dev-pw-1";

async function devApi(env: Record<string, string>, args: string[] = ["--subject", SUBJECT]) {
  try {
    const { stdout } = await run(process.execPath, ["scripts/dev-api.ts", ...args], {
      cwd: packageRoot,
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    return { code: 0, stdout };
  } catch (error) {
    const e = error as { code?: number; stderr?: string };
    return { code: e.code ?? 1, stderr: e.stderr ?? "" };
  }
}

async function snapshot() {
  const [row] = await owner<{ logins: number; users: number; identities: number }[]>`
    SELECT (SELECT count(*)::int FROM pg_roles WHERE rolname = 'api_dev') AS logins,
           (SELECT count(*)::int FROM app.app_user) AS users,
           (SELECT count(*)::int FROM app.user_identity) AS identities`;
  return row;
}

async function cleanup() {
  await owner`DELETE FROM app.app_user WHERE id IN
    (SELECT user_id FROM app.user_identity WHERE subject = ${SUBJECT})`;
  await owner.unsafe("DROP ROLE IF EXISTS api_dev");
}

beforeAll(cleanup);
afterAll(cleanup);

describe("dev-api", () => {
  const valid = () => ({
    OWNER_DATABASE_URL: inject("db").ownerUrl,
    WHENTURE_ENV: "dev",
    API_DEV_PASSWORD: PASSWORD,
  });

  it("dev-api-idempotency", async () => {
    expect((await devApi(valid())).code).toBe(0);
    expect((await devApi(valid())).code).toBe(0);

    expect(await snapshot()).toEqual({ logins: 1, users: 1, identities: 1 });
    const rows = await owner<{ issuer: string; subject: string; user_id: string; id: string }[]>`
      SELECT i.issuer, i.subject, i.user_id, u.id FROM app.user_identity i
      JOIN app.app_user u ON u.id = i.user_id WHERE i.subject = ${SUBJECT}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ issuer: ISSUER, subject: SUBJECT });
    expect(rows[0]?.user_id).toBe(rows[0]?.id);

    const [member] = await owner<{ ok: boolean }[]>`
      SELECT pg_has_role('api_dev', 'whenture_api', 'member') AS ok`;
    expect(member?.ok).toBe(true);
    const url = new URL(inject("db").ownerUrl);
    url.username = "api_dev";
    url.password = PASSWORD;
    const login = postgres(url.toString(), { max: 1, onnotice: () => {} });
    try {
      const [row] = await login<{ u: string }[]>`SELECT current_user AS u`;
      expect(row?.u).toBe("api_dev");
    } finally {
      await login.end();
    }
  });

  it("dev-api-refusal", async () => {
    const cases: Record<string, Record<string, string>> = {
      "WHENTURE_ENV unset": { ...valid(), WHENTURE_ENV: "" },
      "WHENTURE_ENV not dev": { ...valid(), WHENTURE_ENV: "production" },
      "non-localhost URL": {
        ...valid(),
        OWNER_DATABASE_URL: inject("db").ownerUrl.replace(/@[^:/]+/, "@postgres.example"),
      },
      "missing API_DEV_PASSWORD": { ...valid(), API_DEV_PASSWORD: "" },
    };
    await cleanup();
    const before = await snapshot();
    for (const [name, env] of Object.entries(cases)) {
      if (name === "WHENTURE_ENV unset") delete env.WHENTURE_ENV;
      if (name === "missing API_DEV_PASSWORD") delete env.API_DEV_PASSWORD;
      const result = await devApi(env);
      expect(result.code, name).not.toBe(0);
      expect(await snapshot(), name).toEqual(before);
    }
  });

  it("dev-api-env-example", async () => {
    const text = await readFile(new URL("../../../.env.example", import.meta.url), "utf8");
    expect(text.split("\n")).toContain("API_DEV_PASSWORD=CHANGE_ME");
  });
});
