import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const doc = await readFile(
  fileURLToPath(new URL("../../../docs/deploy/backup-restore.md", import.meta.url)),
  "utf8",
);
const lower = doc.toLowerCase();
const build = await readFile(
  fileURLToPath(new URL("../../../docs/deploy/cloud-build.md", import.meta.url)),
  "utf8",
);

describe("no vendor in business code: backup and restore doc", () => {
  it("lists the provider-neutral inputs E1b supplies", () => {
    for (const name of [
      "BACKUP_DATABASE_URL",
      "BACKUP_S3_ENDPOINT",
      "BACKUP_S3_REGION",
      "BACKUP_S3_BUCKET",
      "BACKUP_S3_ACCESS_KEY_ID",
      "BACKUP_S3_SECRET_ACCESS_KEY",
      "BACKUP_S3_FORCE_PATH_STYLE",
      "RESTORE_OWNER_DATABASE_URL",
      "API_DATABASE_URL",
      "OWNER_DATABASE_URL",
    ])
      expect(doc, name).toContain(name);
    expect(lower).toContain("e1b");
    expect(lower).toContain("postgres 18");
  });

  it("covers the off-the-hour schedule, retention, the age alert and the restore procedure", () => {
    expect(lower).toMatch(/off the hour/);
    expect(doc).toMatch(/03:17/);
    expect(doc).toContain("BACKUP_KEEP_DAYS");
    expect(lower).toMatch(/retention/);
    expect(doc).toContain("BACKUP_MAX_AGE_HOURS");
    expect(lower).toMatch(/age alert|age check/);
    expect(doc).toContain("pg_restore --no-owner --no-acl --exit-on-error");
    expect(lower).toMatch(/sha256/);
    expect(lower).toMatch(/cutover checklist/);
    expect(doc).toContain("prices.ensure_partitions");
    // The order matters: pg_restore, then migrations, then roles, then the privilege check
    const order = [
      "Run `pg_restore",
      "Run the migrations",
      "Apply the roles",
      "Check the privileges",
    ].map((step) => doc.indexOf(step));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("the backup doc says flight lookup rows are left out and why", () => {
    /** The one paragraph of a doc that says `marker`, on one line. */
    const paragraph = (text: string, marker: string) => {
      const found = text
        .split(/\n\s*\n/)
        .map((p) => p.replace(/\s+/g, " "))
        .filter((p) => p.includes(marker));
      expect(found, marker).toHaveLength(1);
      return found[0] ?? "";
    };
    const leftOut = paragraph(doc, "rows of `app.flight_lookup`");
    expect(leftOut).toContain("rows of `app.flight_lookup` are left out");
    expect(leftOut).toMatch(/no store of that data past 7 days, and a backup is kept for longer/);
    const precondition = paragraph(build, "the backup must leave out the rows of `flight_lookup`");
    expect(precondition).toContain("precondition is met by STU-958");
  });

  it("names no provider as required", () => {
    for (const vendor of [
      "cloudflare",
      "r2",
      "neon",
      "supabase",
      "aws",
      "amazon",
      "google cloud",
      "backblaze",
      "minio",
      "render",
      "github actions",
      "digitalocean",
      "azure",
      "vercel",
      "fly.io",
    ])
      expect(lower, vendor).not.toMatch(
        new RegExp(`(^|[^a-z0-9])${vendor.replace(".", "\\.")}([^a-z0-9]|$)`),
      );
    expect(lower).toMatch(/any s3-compatible/);
    expect(lower).toMatch(/any postgres 18/);
  });
});
