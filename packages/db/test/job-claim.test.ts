import { beforeEach, describe, expect, it } from "vitest";
import { connect } from "./helpers.ts";

const owner = connect("ownerUrl");
const scraper = connect("scraperUrl");

// The runner's claim query (CLAIM_SQL in apps/scraper/src/jobs/runner.ts), without its pacing filter.
const CLAIM = `
  UPDATE prices.scrape_job
     SET status = 'running', attempts = attempts + 1, started_at = now(), locked_by = $1
   WHERE id = (SELECT id FROM prices.scrape_job
                WHERE status = 'queued' AND scheduled_for <= now()
                ORDER BY priority, scheduled_for
                FOR UPDATE SKIP LOCKED LIMIT 1)
  RETURNING *`;

type Job = { dedupe_key: string; status: string; attempts: number; locked_by: string | null };

async function addJob(key: string, priority: number, minutesFromNow: number, status = "queued") {
  await owner`
    INSERT INTO prices.scrape_job (source, kind, params, scheduled_for, priority, dedupe_key, status)
    VALUES ('stub', 'month_calendar', '{}', now() + make_interval(mins => ${minutesFromNow}),
            ${priority}, ${key}, ${status})`;
}

beforeEach(async () => {
  await owner`DELETE FROM prices.scrape_job`;
});

describe("job claim", () => {
  it("takes the highest-priority due job, oldest first, and skips the rest", async () => {
    await addJob("p5-due", 5, -30);
    await addJob("p1-later", 1, 30); // not due yet
    await addJob("p1-done", 1, -60, "done");
    await addJob("p2-due-newer", 2, -5);
    await addJob("p2-due-older", 2, -20);

    const claimed: string[] = [];
    for (let i = 0; i < 4; i++) {
      const rows = await scraper.unsafe<Job[]>(CLAIM, ["runner-1"]);
      if (rows[0]) claimed.push(rows[0].dedupe_key);
    }
    expect(claimed).toEqual(["p2-due-older", "p2-due-newer", "p5-due"]);

    const [first] = await owner<Job[]>`
      SELECT * FROM prices.scrape_job WHERE dedupe_key = 'p2-due-older'`;
    expect(first).toMatchObject({ status: "running", attempts: 1, locked_by: "runner-1" });
  });

  it("does not hand the same job to two runners", async () => {
    await addJob("only", 3, -1);
    const [a, b] = await Promise.all([
      scraper.unsafe<Job[]>(CLAIM, ["runner-a"]),
      scraper.unsafe<Job[]>(CLAIM, ["runner-b"]),
    ]);
    expect(a.length + b.length).toBe(1);
  });

  it("is planned with scrape_job_queue_idx", async () => {
    // A realistic queue: mostly finished jobs, a few queued ones.
    await owner`
      INSERT INTO prices.scrape_job (source, kind, params, scheduled_for, priority, dedupe_key, status)
      SELECT 'stub', 'month_calendar', '{}', now() - make_interval(mins => g), 1 + g % 6,
             'done-' || g, 'done'
        FROM generate_series(1, 20000) g`;
    for (let i = 0; i < 20; i++) await addJob(`queued-${i}`, 1 + (i % 6), i - 10);
    await owner`ANALYZE prices.scrape_job`;

    const plan = await scraper.unsafe<{ "QUERY PLAN": unknown }[]>(
      `EXPLAIN (FORMAT JSON) ${CLAIM.replace("$1", "'runner-1'")}`,
    );
    const text = JSON.stringify(plan);
    expect(text).toContain('"Index Name":"scrape_job_queue_idx"');
  });
});
