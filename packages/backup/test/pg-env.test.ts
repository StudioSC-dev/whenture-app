import { describe, expect, it } from "vitest";
import { childEnv } from "../src/pg.ts";

describe("child process environment", () => {
  it("keeps PG18_IMAGE and unrelated names, and drops libpq names and this program's secrets", () => {
    const env = childEnv(
      { PGHOST: "db.example.test" },
      {
        PATH: "/usr/bin",
        PG18_IMAGE: "postgres:18.1",
        PGPASSWORD: "old",
        PGSERVICE: "x",
        PGPASSFILE: "/tmp/x",
        PGOPTIONS: "-c x=1",
        BACKUP_S3_SECRET_ACCESS_KEY: "s",
        API_DATABASE_URL: "postgres://u:p@h/d",
      },
    );
    expect(env.PG18_IMAGE).toBe("postgres:18.1");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.PGHOST).toBe("db.example.test");
    for (const name of ["PGPASSWORD", "PGSERVICE", "PGPASSFILE", "PGOPTIONS"])
      expect(env[name]).toBeUndefined();
    expect(env.BACKUP_S3_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.API_DATABASE_URL).toBeUndefined();
  });
});
