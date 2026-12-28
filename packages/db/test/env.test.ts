import { execFile } from "node:child_process";
import { type AddressInfo, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { databaseUrlOverride } from "@whenture/config/database-url";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { devApiRefusal, mockSeedRefusal, resetRefusal } from "../scripts/env.ts";

const local = "postgres://whenture_owner:dev@localhost:5432/whenture";

describe("db:reset guard", () => {
  it("allows a localhost database when WHENTURE_ENV is dev", () => {
    expect(resetRefusal(local, { WHENTURE_ENV: "dev" })).toBeNull();
    expect(
      resetRefusal(local.replace("localhost", "127.0.0.1"), { WHENTURE_ENV: "dev" }),
    ).toBeNull();
  });

  it("refuses without WHENTURE_ENV=dev", () => {
    expect(resetRefusal(local, {})).toMatch(/WHENTURE_ENV/);
    expect(resetRefusal(local, { WHENTURE_ENV: "production" })).toMatch(/WHENTURE_ENV/);
  });

  it("refuses any host that is not this machine", () => {
    const remote = "postgres://whenture_owner:x@postgres:5432/whenture";
    expect(resetRefusal(remote, { WHENTURE_ENV: "dev" })).toMatch(/postgres/);
    const tailnet = "postgres://whenture_owner:x@100.64.0.1:5432/whenture";
    expect(resetRefusal(tailnet, { WHENTURE_ENV: "dev" })).toMatch(/100\.64\.0\.1/);
  });
});

describe("a URL that opens another database than it names", () => {
  const dev = { WHENTURE_ENV: "dev" };

  it.each([
    ["host", "host=db.example.com", /must not set host /],
    ["a repeated host", "host=localhost&host=db.example.com", /must not set host /],
    ["an encoded key", "%68ost=db.example.com", /must not set host /],
    ["dbname and user", "dbname=other&user=other", /must not set dbname, user /],
  ])("every dev script's guard refuses %s in the query", (_name, query, reason) => {
    for (const refusal of [resetRefusal, devApiRefusal, mockSeedRefusal]) {
      const message = refusal(`${local}?${query}`, dev);
      expect(message).toMatch(reason);
      expect(message).not.toContain("example");
      expect(refusal(`${local}?sslmode=disable&connect_timeout=2`, dev)).toBeNull();
    }
  });

  it("refuses a raw # that hides the real host", () => {
    const url = "postgres://localhost#x:hunter2@db.example.com:5432/whenture";
    expect(new URL(url).hostname).toBe("localhost");
    expect(postgres(url).options.host).toEqual(["db.example.com"]);
    expect(resetRefusal(url, dev)).toMatch(/raw "#"/);
    expect(resetRefusal(url, dev)).not.toMatch(/hunter2|example/);
  });

  // Asks the installed driver, so a version that honours another name fails here.
  it.each([
    ...["host", "port", "user", "password", "dbname", "database"].map((n) => [n, true] as const),
    ...["hostaddr", "HOST", "hostname", "username", "pass", "db", "path", "service"].map(
      (n) => [n, false] as const,
    ),
  ])("the driver's answer to ?%s= (moves the connection: %s) is covered", (name, moves) => {
    const target = (url: string) => {
      const { host, port, path, user, pass, database, connection } = postgres(url).options;
      const sent = connection as Record<string, unknown>;
      return { host, port, path, user: sent.user ?? user, pass, db: sent.database ?? database };
    };
    const url = `${local}?${name}=1`;
    expect(JSON.stringify(target(url)) !== JSON.stringify(target(local))).toBe(moves);
    if (moves) expect(databaseUrlOverride(url)).not.toBeNull();
  });

  it.each([
    ["db:reset", "scripts/reset.ts", []],
    ["db:dev-api", "scripts/dev-api.ts", ["--subject", "s"]],
    ["db:seed-mock", "seed/mock-prices.ts", []],
  ])(
    "%s exits before it opens a connection",
    async (_name, script, args) => {
      let opened = 0;
      const server = createServer((socket) => {
        opened += 1;
        socket.destroy();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      try {
        const run = await new Promise<{ failed: boolean; stderr: string }>((resolve) => {
          execFile(
            process.execPath,
            [script, ...args],
            {
              cwd: fileURLToPath(new URL("../", import.meta.url)),
              timeout: 10_000,
              env: {
                PATH: process.env.PATH ?? "",
                ...dev,
                API_DEV_PASSWORD: "x",
                OWNER_DATABASE_URL: `postgres://o:hunter2@localhost:1/whenture?host=127.0.0.1&port=${port}`,
              },
            },
            (error, _stdout, stderr) => resolve({ failed: error !== null, stderr }),
          );
        });
        expect(opened).toBe(0);
        expect(run.failed).toBe(true);
        expect(run.stderr).toContain("must not set host, port ");
        expect(run.stderr).not.toContain("hunter2");
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    },
    20_000,
  );
});
