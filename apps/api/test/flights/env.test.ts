import { describe, expect, inject, it } from "vitest";
import { DEV_AUDIENCE, DEV_ISSUER } from "../../dev/issuer.ts";
import { apiEnvSchema, loadApiEnv } from "../../src/env.ts";
import { startApi } from "../helpers.ts";

/* STU-951 AC10: the flight lookup settings are checked at startup. */

const required = {
  API_DATABASE_URL: "postgres://api_test:x@localhost:5432/whenture",
  OIDC_ISSUER: DEV_ISSUER,
  OIDC_AUDIENCE: DEV_AUDIENCE,
};

const KEY = "made-up-flight-key-5d1e77";

/** Loads `env` and returns what is printed before the process would exit, or null if it loads. */
function refusal(env: Record<string, string | undefined>): string | null {
  const logs: string[] = [];
  try {
    loadApiEnv({
      env: { ...required, ...env },
      log: (line) => logs.push(line),
      exit: () => {
        throw new Error("exit");
      },
    });
    return null;
  } catch {
    return logs.join("\n");
  }
}

describe("flight lookup settings", () => {
  it("the provider defaults to none", () => {
    const env = apiEnvSchema.parse(required);
    expect(env.FLIGHTS_PROVIDER).toBe("none");
    expect(env.AERODATABOX_RAPIDAPI_KEY).toBeUndefined();
    expect(env.AERODATABOX_BASE_URL).toBe("https://aerodatabox.p.rapidapi.com");
    for (const provider of ["none", "fake", "aerodatabox"]) {
      const extra = provider === "aerodatabox" ? { AERODATABOX_RAPIDAPI_KEY: KEY } : {};
      expect(refusal({ FLIGHTS_PROVIDER: provider, ...extra }), provider).toBeNull();
    }
    expect(refusal({ FLIGHTS_PROVIDER: "fake", AERODATABOX_BASE_URL: "" })).toBeNull();
    for (const bad of ["", "Fake", "real"]) {
      expect(refusal({ FLIGHTS_PROVIDER: bad })).toMatch(/^ {2}FLIGHTS_PROVIDER: /m);
    }
    expect(refusal({ AERODATABOX_BASE_URL: "ftp://example.test" })).toMatch(
      /^ {2}AERODATABOX_BASE_URL: /m,
    );
  });

  it("aerodatabox without its key fails startup, naming the variable and not a value", async () => {
    for (const key of [undefined, "", "   "]) {
      const text = refusal({ FLIGHTS_PROVIDER: "aerodatabox", AERODATABOX_RAPIDAPI_KEY: key });
      const lines = (text ?? "").split("\n").filter((line) => line.startsWith("  "));
      expect(lines).toEqual([
        "  AERODATABOX_RAPIDAPI_KEY: missing (FLIGHTS_PROVIDER=aerodatabox needs it)",
      ]);
    }
    // Another bad setting beside a set key: the key's value is printed nowhere.
    const text = refusal({
      FLIGHTS_PROVIDER: "aerodatabox",
      AERODATABOX_RAPIDAPI_KEY: KEY,
      FLIGHT_LOOKUPS_HARD_WEEKLY: "0",
    });
    expect(text).toMatch(/^ {2}FLIGHT_LOOKUPS_HARD_WEEKLY: /m);
    expect(text).not.toContain(KEY);

    // The real process stops before it listens.
    const started = await startApi(inject("db").apiUrl, { FLIGHTS_PROVIDER: "aerodatabox" });
    expect(started.listening).toBe(false);
    expect(started.code).toBe(1);
    expect(started.stderr).toMatch(/^ {2}AERODATABOX_RAPIDAPI_KEY: missing/m);
    const withBadCap = await startApi(inject("db").apiUrl, {
      FLIGHTS_PROVIDER: "aerodatabox",
      AERODATABOX_RAPIDAPI_KEY: KEY,
      FLIGHT_LOOKUPS_SOFT_DAILY: "ten",
    });
    expect(withBadCap.code).toBe(1);
    expect(withBadCap.stderr).toMatch(/FLIGHT_LOOKUPS_SOFT_DAILY/);
    expect(withBadCap.stderr).not.toContain(KEY);
  }, 60_000);

  it("the caps default to 10 and 35 and refuse 0, a fraction and text", () => {
    const env = apiEnvSchema.parse(required);
    expect(env.FLIGHT_LOOKUPS_SOFT_DAILY).toBe(10);
    expect(env.FLIGHT_LOOKUPS_HARD_WEEKLY).toBe(35);
    const set = apiEnvSchema.parse({
      ...required,
      FLIGHT_LOOKUPS_SOFT_DAILY: "2",
      FLIGHT_LOOKUPS_HARD_WEEKLY: " 3 ",
    });
    expect([set.FLIGHT_LOOKUPS_SOFT_DAILY, set.FLIGHT_LOOKUPS_HARD_WEEKLY]).toEqual([2, 3]);
    // Empty counts as unset, as in .env.example.
    expect(apiEnvSchema.parse({ ...required, FLIGHT_LOOKUPS_SOFT_DAILY: "" })).toMatchObject({
      FLIGHT_LOOKUPS_SOFT_DAILY: 10,
    });
    for (const name of ["FLIGHT_LOOKUPS_SOFT_DAILY", "FLIGHT_LOOKUPS_HARD_WEEKLY"]) {
      for (const value of ["0", "1.5", "ten", "-3", "1e1"]) {
        const lines = (refusal({ [name]: value }) ?? "")
          .split("\n")
          .filter((line) => line.startsWith("  "));
        expect(lines, `${name}=${value}`).toEqual([
          `  ${name}: must be a whole number of 1 or more`,
        ]);
      }
    }
  });
});
