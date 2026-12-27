import { createHash } from "node:crypto";
import type { Db } from "@whenture/db";
import { sql } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { ProblemError } from "./problem.ts";
import type { ApiEnv } from "./types.ts";

/*
 * Idempotency for every write route. The key row is inserted first, in the same transaction as
 * the change, so a concurrent twin waits on it; the status and body are stored before commit. A
 * request that fails rolls back and stores nothing, so a retry runs again. Keys are per user; a
 * row older than 24 hours counts as absent and is replaced.
 */

/** A database transaction, as `db.transaction` hands it to its callback. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const IDEMPOTENCY_HEADER = "Idempotency-Key";

/** 1 to 255 visible ASCII characters. */
const KEY = /^[\x21-\x7e]{1,255}$/;

/** The header value when it is well formed, else null. */
export function idempotencyKeyOf(value: string | undefined): string | null {
  return value !== undefined && KEY.test(value) ? value : null;
}

/**
 * Route middleware, mounted before the body is validated: a missing or malformed key is 400
 * `idempotency_key_required`, and nothing is written.
 */
export function requireIdempotencyKey(): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    if (idempotencyKeyOf(c.req.header(IDEMPOTENCY_HEADER)) === null) {
      throw new ProblemError("idempotency_key_required", {
        detail: "Send an Idempotency-Key header of 1 to 255 visible ASCII characters",
      });
    }
    await next();
  };
}

/** JSON with object keys sorted at every level, so equal bodies hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** SHA-256 over the method, the path and the canonical JSON body. */
export function requestHash(method: string, path: string, body: unknown): string {
  return createHash("sha256")
    .update(`${method.toUpperCase()}\n${path}\n${canonicalJson(body)}`)
    .digest("hex");
}

/** A key older than 24 hours counts as absent. */
const EXPIRED = sql`created_at < now() - interval '24 hours'`;

function checkSameRequest(storedHash: string, hash: string): void {
  if (storedHash === hash) return;
  throw new ProblemError("idempotency_key_reused", {
    detail: "This Idempotency-Key was used for a different request",
  });
}

export type Reservation = { kind: "new" } | { kind: "replay"; status: number; body: unknown };

/**
 * Reserves `(userId, key)` for this request inside `tx`. A fresh or expired key is reserved
 * (`new`); the same hash within 24 hours is a `replay` of the stored answer; another hash is
 * 422 `idempotency_key_reused`. With `expires: false` (the import's keys) a key never expires,
 * so the same file replays however long after the first import.
 */
export async function reserveIdempotencyKey(
  tx: Tx,
  userId: string,
  key: string,
  hash: string,
  options: { expires?: boolean } = {},
): Promise<Reservation> {
  const expires = options.expires ?? true;
  const inserted = await tx.execute(sql`
    INSERT INTO app.idempotency_key (user_id, key, request_hash, status, response)
    VALUES (${userId}, ${key}, ${hash}, 0, NULL)
    ON CONFLICT (user_id, key) DO NOTHING
    RETURNING 1 AS ok`);
  if (inserted.length > 0) return { kind: "new" };
  const [existing] = (await tx.execute(sql`
    SELECT request_hash, status, response, ${EXPIRED} AS expired
      FROM app.idempotency_key
     WHERE user_id = ${userId} AND key = ${key}
       FOR UPDATE`)) as unknown as {
    request_hash: string;
    status: number;
    response: unknown;
    expired: boolean;
  }[];
  if (existing === undefined) {
    // The twin that held the key rolled back between our two statements: take the key now.
    return await reserveIdempotencyKey(tx, userId, key, hash, options);
  }
  if (expires && existing.expired) {
    await tx.execute(sql`
      UPDATE app.idempotency_key
         SET request_hash = ${hash}, status = 0, response = NULL, created_at = now()
       WHERE user_id = ${userId} AND key = ${key}`);
    return { kind: "new" };
  }
  checkSameRequest(existing.request_hash, hash);
  return { kind: "replay", status: existing.status, body: existing.response };
}

/** Stores the answer for a reserved key, in the same transaction as the change. */
export async function storeIdempotentResponse(
  tx: Tx,
  userId: string,
  key: string,
  status: number,
  body: unknown,
): Promise<void> {
  await tx.execute(sql`
    UPDATE app.idempotency_key
       SET status = ${status}, response = ${JSON.stringify(body)}::jsonb
     WHERE user_id = ${userId} AND key = ${key}`);
}

type Answer = { status: 200 | 201 | 202; body: unknown };

/** The user, the key and the hash a write's stored answer is found by. */
function requestOf(c: Context<ApiEnv>, body: unknown) {
  const key = idempotencyKeyOf(c.req.header(IDEMPOTENCY_HEADER));
  if (key === null) throw new ProblemError("idempotency_key_required");
  return { userId: c.get("userId"), key, hash: requestHash(c.req.method, c.req.path, body) };
}

function answerResponse(answer: { status: number; body: unknown }, replayed: boolean): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (replayed) headers["Idempotent-Replayed"] = "true";
  return new Response(JSON.stringify(answer.body), { status: answer.status, headers });
}

/**
 * The answer this request already got, under the rules of `idempotentWrite`, or undefined when it
 * is new. For a write that does something outside the database first, which a replay must not do
 * again. It reserves nothing, so the write itself still goes through `idempotentWrite`.
 */
export async function storedAnswer(
  db: Db,
  c: Context<ApiEnv>,
  body: unknown,
): Promise<Response | undefined> {
  const { userId, key, hash } = requestOf(c, body);
  const [existing] = (await db.execute(sql`
    SELECT request_hash, status, response FROM app.idempotency_key
     WHERE user_id = ${userId} AND key = ${key} AND NOT ${EXPIRED}`)) as unknown as {
    request_hash: string;
    status: number;
    response: unknown;
  }[];
  if (existing === undefined) return undefined;
  checkSameRequest(existing.request_hash, hash);
  return answerResponse({ status: existing.status, body: existing.response }, true);
}

/**
 * Runs one write route idempotently: reserve the key, apply, store the answer, commit, all in one
 * transaction. A replay answers with the stored status and body plus `Idempotent-Replayed: true`.
 * `body` is the request body after schema parsing (transformations and defaults applied), so two
 * bodies that parse alike hash alike. `onApplied` is called when a new write has only its commit
 * left: an error before it wrote nothing, an error after it leaves the commit unknown.
 */
export async function idempotentWrite(
  db: Db,
  c: Context<ApiEnv>,
  body: unknown,
  apply: (tx: Tx) => Promise<Answer>,
  onApplied?: () => void,
): Promise<Response> {
  const { userId, key, hash } = requestOf(c, body);
  const result = await db.transaction(async (tx) => {
    const reservation = await reserveIdempotencyKey(tx, userId, key, hash);
    if (reservation.kind === "replay") return { ...reservation, replayed: true };
    const answer = await apply(tx);
    await storeIdempotentResponse(tx, userId, key, answer.status, answer.body);
    onApplied?.();
    return { ...answer, replayed: false };
  });
  return answerResponse(result, result.replayed);
}
