import { describe, expect, it } from "vitest";
import { connect } from "./helpers.ts";

const owner = connect("ownerUrl");
const scraper = connect("scraperUrl");
const analytics = connect("analyticsUrl");

/** Partition names per table, oldest first. */
async function partitions() {
  const rows = await owner<{ parent: string; name: string }[]>`
    SELECT p.relname AS parent, c.relname AS name
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
      JOIN pg_namespace n ON n.oid = p.relnamespace
     WHERE n.nspname = 'prices' AND p.relname IN ('flight_price_obs', 'hotel_price_obs')
     ORDER BY 1, 2`;
  return rows.map((r) => r.name);
}

/** Expected names for the current UTC month plus `ahead` months. */
function expected(ahead: number) {
  const now = new Date();
  const months = Array.from({ length: ahead + 1 }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
    return `${d.getUTCFullYear()}_${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  });
  return [
    ...months.map((m) => `flight_price_obs_${m}`),
    ...months.map((m) => `hotel_price_obs_${m}`),
  ];
}

describe("prices.ensure_partitions", () => {
  it("has created the current month plus three ahead after db:migrate", async () => {
    expect(await partitions()).toEqual(expected(3));
  });

  it("is idempotent, whatever the caller's time zone", async () => {
    await scraper`SELECT prices.ensure_partitions(3)`;
    await scraper.begin(async (tx) => {
      await tx`SET LOCAL TimeZone = 'Asia/Manila'`;
      await tx`SELECT prices.ensure_partitions(3)`;
    });
    expect(await partitions()).toEqual(expected(3));
  });

  it("adds months when asked for more and still accepts current rows", async () => {
    await scraper`SELECT prices.ensure_partitions(4)`;
    expect(await partitions()).toEqual(expected(4));
    await scraper`
      INSERT INTO prices.flight_price_obs
        (observed_at, source, route_id, origin, dest, depart_date, cabin, filter, price_minor, currency)
      VALUES (now(), 'stub', uuidv7(), 'MNL', 'HND', current_date + 90, 'economy', 'cheapest', 2500000, 'PHP')`;
  });

  it("runs as its owner with a pinned search_path", async () => {
    const [fn] = await owner<{ definer: boolean; owner: string; config: string[] }[]>`
      SELECT p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner, p.proconfig AS config
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'prices' AND p.proname = 'ensure_partitions'`;
    expect(fn?.definer).toBe(true);
    expect(fn?.owner).toBe("whenture_owner");
    expect(fn?.config).toContain("search_path=prices, pg_temp");
  });

  it("can be executed by the scraper role only", async () => {
    const rows = await owner<{ role: string }[]>`
      SELECT r.rolname AS role FROM pg_roles r
       WHERE r.rolname NOT LIKE 'pg\_%' AND NOT r.rolsuper
         AND has_function_privilege(r.oid, 'prices.ensure_partitions(int)', 'EXECUTE')
       ORDER BY 1`;
    expect(rows.map((r) => r.role)).toEqual(["scraper_test", "whenture_scraper"]);
    await expect(analytics`SELECT prices.ensure_partitions(3)`).rejects.toMatchObject({
      code: "42501",
    });
  });
});
