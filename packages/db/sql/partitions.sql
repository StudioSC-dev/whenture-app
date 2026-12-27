-- Monthly partitions for prices.flight_price_obs and prices.hotel_price_obs.
--
-- Applied by `pnpm db:migrate` right after the Drizzle migrations, as the owner role, so the
-- function is owned by the table owner. Safe to run any number of times.
--
-- prices.ensure_partitions(months_ahead) creates the current month plus `months_ahead` months
-- for both tables. Month boundaries are in UTC (the function pins TimeZone), so the bounds never
-- depend on the caller's session time zone. Creating a partition needs the table owner, hence
-- SECURITY DEFINER. EXECUTE goes to whenture_scraper only, in sql/roles.sql, because the role
-- may not exist yet when this file runs. The scheduler calls it daily with 3.

CREATE OR REPLACE FUNCTION prices.ensure_partitions(months_ahead int)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = prices, pg_temp
SET "TimeZone" = 'UTC'
AS $$
DECLARE
  first_month timestamptz := date_trunc('month', now());
  month_start timestamptz;
  month_end timestamptz;
  parent text;
BEGIN
  IF months_ahead IS NULL OR months_ahead < 0 OR months_ahead > 24 THEN
    RAISE EXCEPTION 'months_ahead must be between 0 and 24, got %', months_ahead;
  END IF;

  FOR i IN 0..months_ahead LOOP
    month_start := first_month + make_interval(months => i);
    month_end := month_start + interval '1 month';
    FOREACH parent IN ARRAY ARRAY['flight_price_obs', 'hotel_price_obs'] LOOP
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS prices.%I PARTITION OF prices.%I FOR VALUES FROM (%L) TO (%L)',
        parent || '_' || to_char(month_start, 'YYYY_MM'),
        parent,
        month_start,
        month_end
      );
    END LOOP;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION prices.ensure_partitions(int) FROM PUBLIC;

SELECT prices.ensure_partitions(3);
