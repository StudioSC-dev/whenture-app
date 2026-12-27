import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DEV_AUDIENCE, DEV_ISSUER, signDevToken, writeDevKeys } from "../../dev/issuer.ts";
import { API_ENV_NAMES, apiDir, envWithout, insertUser, ownerSql } from "../helpers.ts";
import { newId, newKey } from "../trips/harness.ts";

/* STU-951 AC11: no flight number, date, airport or key in the logs. */

const D = "2027-02-17";
const KEY = "made-up-logs-key-6a2f08e1";
const owner = ownerSql(inject("db").ownerUrl);
const subject = `sub-flight-logs-${newId()}`;
let userId: string;

beforeAll(async () => {
  userId = await insertUser(owner, { issuer: DEV_ISSUER, subject });
  await owner`DELETE FROM app.flight_source_call`;
});

afterAll(async () => {
  await owner`DELETE FROM app.app_user WHERE id = ${userId}`;
  await owner`DELETE FROM app.flight_source_call`;
  await owner.end();
});

/** What may not be in a log line: the flights, their dates, their airports and the key. */
const FORBIDDEN = [
  "ZZ428",
  "ZZ404",
  "ZZ500",
  "ZZ 428",
  D,
  "2027-02-18",
  "MNL",
  "HND",
  "Manila",
  "Haneda",
  "Asia/Manila",
  "Asia/Tokyo",
  KEY,
];

/** The local source: ZZ428 answers, ZZ404 is not found, ZZ500 is down. */
function answerFor(url: string): { status: number; body?: unknown } {
  if (url.includes("/ZZ404/")) return { status: 404 };
  if (url.includes("/ZZ500/")) return { status: 500, body: { message: "down" } };
  return {
    status: 200,
    body: [
      {
        departure: {
          airport: { iata: "MNL", name: "Manila Ninoy Aquino", timeZone: "Asia/Manila" },
          scheduledTime: { utc: "2027-02-17 15:50Z", local: "2027-02-17 23:50+08:00" },
          terminal: "3",
          quality: ["Basic"],
        },
        arrival: {
          airport: { iata: "HND", name: "Tokyo Haneda", timeZone: "Asia/Tokyo" },
          scheduledTime: { utc: "2027-02-17 20:10Z", local: "2027-02-18 05:10+09:00" },
          terminal: "2",
          quality: ["Basic"],
        },
        number: "ZZ 428",
        status: "Expected",
        codeshareStatus: "IsOperator",
        isCargo: false,
      },
    ],
  };
}

describe("logs", () => {
  it("no flight number, date, airport or key is in any log line", async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? "");
      const { status, body } = answerFor(req.url ?? "");
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dir = await mkdtemp(join(tmpdir(), "whenture-flight-logs-"));
    const keys = await writeDevKeys(dir);
    // A startup with the key set, and every line it writes until it has stopped.
    const child = spawn(process.execPath, ["src/main.ts"], {
      cwd: apiDir,
      env: {
        ...envWithout(...API_ENV_NAMES),
        API_DATABASE_URL: inject("db").apiUrl,
        API_PORT: "0",
        OIDC_ISSUER: DEV_ISSUER,
        OIDC_AUDIENCE: DEV_AUDIENCE,
        OIDC_JWKS_FILE: keys.jwksPath,
        FLIGHTS_PROVIDER: "aerodatabox",
        AERODATABOX_RAPIDAPI_KEY: KEY,
        AERODATABOX_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines: string[] = [];
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.stderr.on("data", (chunk: Buffer) => lines.push(...chunk.toString().split("\n")));
    try {
      const listening = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no start: ${lines.join("\n")}`)), 20_000);
        createInterface({ input: child.stdout }).on("line", (line) => {
          lines.push(line);
          if (!line.includes('"msg":"listening"')) return;
          clearTimeout(timer);
          resolve(JSON.parse(line) as Record<string, unknown>);
        });
      });
      const base = `http://127.0.0.1:${listening.port}`;
      const bearer = { Authorization: `Bearer ${await signDevToken({ dir, subject })}` };

      const outcomes: Record<string, unknown> = {};
      for (const flightNumber of ["ZZ428", "ZZ404", "ZZ500"]) {
        const id = newId();
        const queued = await fetch(`${base}/v1/flight-lookups`, {
          method: "POST",
          headers: { ...bearer, "Content-Type": "application/json", "Idempotency-Key": newKey() },
          body: JSON.stringify({ id, flightNumber, date: D }),
        });
        expect(queued.status).toBe(202);
        for (let poll = 0; poll < 20; poll++) {
          const res = await fetch(`${base}/v1/flight-lookups/${id}`, { headers: bearer });
          const body = (await res.json()) as Record<string, unknown>;
          if (body.status === "done" || body.status === "failed") {
            outcomes[flightNumber] = body.status === "done" ? "done" : body.reason;
            break;
          }
        }
      }
      expect(outcomes).toEqual({ ZZ428: "done", ZZ404: "not_found", ZZ500: "unavailable" });
      // Four calls: one each, and two for the source that was down.
      expect(requests.map((url) => url.split("/")[3])).toEqual([
        "ZZ428",
        "ZZ404",
        "ZZ500",
        "ZZ500",
      ]);
    } finally {
      child.kill("SIGTERM");
      await exited;
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }

    const written = lines.filter((line) => line.trim() !== "");
    // The log is not empty: startup, requests, the failed calls and the stop are all in it.
    const messages = written.map((line) => (JSON.parse(line) as { msg?: string }).msg);
    expect(messages).toContain("listening");
    expect(messages).toContain("stopped");
    expect(messages.filter((msg) => msg === "flight lookup call failed")).toHaveLength(2);
    expect(written.some((line) => line.includes("/v1/flight-lookups"))).toBe(true);
    for (const line of written) {
      for (const text of FORBIDDEN) expect(line, `${text} in ${line}`).not.toContain(text);
    }
  }, 60_000);
});
