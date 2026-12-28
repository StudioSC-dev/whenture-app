import type { ISql, Sql } from "postgres";
import type { SourceId } from "../sources/types.ts";

export type RunOutcome = "ok" | "parse_error" | "blocked" | "timeout" | "error";

export const PAUSE_HOURS = 6;
export const FAILURES_BEFORE_PAUSE = 3;

export type PauseReason = "blocked" | "failures";

export type SourceStep = {
  consecutiveFailures: number;
  pause: PauseReason | null;
};

/**
 * Pure: the source's next back-off state after a run. Success clears the failure count. A block
 * page or CAPTCHA pauses at once; any other failure pauses on the third in a row. Pausing resets
 * the count, so the source gets a fresh three tries when the pause ends.
 */
export function nextSourceStep(consecutiveFailures: number, outcome: RunOutcome): SourceStep {
  if (outcome === "ok") return { consecutiveFailures: 0, pause: null };
  if (outcome === "blocked") return { consecutiveFailures: 0, pause: "blocked" };
  const failures = consecutiveFailures + 1;
  if (failures >= FAILURES_BEFORE_PAUSE) return { consecutiveFailures: 0, pause: "failures" };
  return { consecutiveFailures: failures, pause: null };
}

/**
 * Timestamps cross raw postgres.js queries in this app as epoch milliseconds (float8): createDb's
 * Drizzle client turns off postgres.js's timestamp parsing for the whole pool. A pause end is
 * rounded up to the millisecond so a job put back "at the pause end" is never just before it.
 */

/** The source's pause end when it is paused now (database time), else null. */
export async function activePause(sql: ISql, source: SourceId): Promise<Date | null> {
  const [row] = await sql<{ pausedUntilMs: number }[]>`
    SELECT (extract(epoch FROM paused_until) * 1000)::float8 AS "pausedUntilMs" FROM prices.source_state
     WHERE source = ${source} AND paused_until > now()`;
  return row === undefined ? null : new Date(Math.ceil(row.pausedUntilMs));
}

export type SourceUpdate = SourceStep & { pausedUntil: Date | null };

/**
 * Applies a run's outcome to `source_state` in one transaction (row locked, created on first use).
 * Returns the new state, with `pause` set when this run paused the source.
 */
export async function recordSourceOutcome(
  sql: Sql,
  source: SourceId,
  outcome: RunOutcome,
  note: string | null,
): Promise<SourceUpdate> {
  return sql.begin(async (tx) => {
    await tx`
      INSERT INTO prices.source_state (source) VALUES (${source})
      ON CONFLICT (source) DO NOTHING`;
    const [current] = await tx<{ consecutiveFailures: number }[]>`
      SELECT consecutive_failures AS "consecutiveFailures" FROM prices.source_state
       WHERE source = ${source} FOR UPDATE`;
    const step = nextSourceStep(current?.consecutiveFailures ?? 0, outcome);
    const [row] = await tx<{ pausedUntilMs: number | null }[]>`
      UPDATE prices.source_state
         SET consecutive_failures = ${step.consecutiveFailures},
             last_ok_at = CASE WHEN ${outcome === "ok"} THEN now() ELSE last_ok_at END,
             last_block_at = CASE WHEN ${outcome === "blocked"} THEN now() ELSE last_block_at END,
             paused_until = CASE WHEN ${step.pause !== null}
                                 THEN now() + make_interval(hours => ${PAUSE_HOURS})
                                 ELSE paused_until END,
             note = CASE WHEN ${step.pause !== null} THEN ${note} ELSE note END
       WHERE source = ${source}
      RETURNING (extract(epoch FROM paused_until) * 1000)::float8 AS "pausedUntilMs"`;
    const ms = row?.pausedUntilMs ?? null;
    return { ...step, pausedUntil: ms === null ? null : new Date(Math.ceil(ms)) };
  });
}
