import { createHash, randomBytes } from "node:crypto";
import { type Db, schema } from "@whenture/db";
import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm";

/*
 * Our own browser sessions. The browser holds 32 random bytes in a cookie; `app.auth_session`
 * holds only their SHA-256, next to the identity that signed in. Every time is the database's.
 */

/** A session ends this long after its last renewal. */
export const SESSION_IDLE_DAYS = 30;
/** And never later than this after the sign-in. The cookie lives this long too. */
export const SESSION_MAX_DAYS = 180;
/** A request renews the session once its last renewal is older than this. */
export const SESSION_RENEW_AFTER_HOURS = 24;

const { authSession, userIdentity, appUser } = schema;

/** In hours, so a change to summer time in the database's zone cannot stretch a day. */
const hours = (count: number) => sql.raw(`interval '${count} hours'`);
const idle = hours(SESSION_IDLE_DAYS * 24);
const longest = hours(SESSION_MAX_DAYS * 24);
const renewAfter = hours(SESSION_RENEW_AFTER_HOURS);

/** 32 bytes as base64url without padding. */
const SESSION_VALUE = /^[A-Za-z0-9_-]{43}$/;

const hashOf = (value: string) => createHash("sha256").update(value).digest("hex");

/** `(issuer, subject)` as it belongs to a user that is not deleted. One index read. */
export const liveIdentity = (issuer: string, subject: string) =>
  and(
    eq(userIdentity.issuer, issuer),
    eq(userIdentity.subject, subject),
    isNull(appUser.deletedAt),
  );

/**
 * Signs an existing traveler's browser in: returns the new session value, or null when the
 * identity belongs to no user. In one transaction it also deletes the session the browser came
 * with (`replaces`) and every expired one, so a failure leaves the old session working.
 */
export async function createSession(
  db: Db,
  identity: { issuer: string; subject: string },
  replaces: string | undefined,
): Promise<string | null> {
  const value = randomBytes(32).toString("base64url");
  return await db.transaction(async (tx) => {
    const [found] = await tx
      .select({ id: userIdentity.id })
      .from(userIdentity)
      .innerJoin(appUser, eq(appUser.id, userIdentity.userId))
      .where(liveIdentity(identity.issuer, identity.subject))
      .limit(1);
    if (found === undefined) return null;
    const expired = lte(authSession.expiresAt, sql`now()`);
    await tx
      .delete(authSession)
      .where(
        replaces === undefined ? expired : or(expired, eq(authSession.tokenHash, hashOf(replaces))),
      );
    await tx.insert(authSession).values({
      identityId: found.id,
      tokenHash: hashOf(value),
      expiresAt: sql`now() + ${idle}`,
    });
    return value;
  });
}

/**
 * The user a session value belongs to, or undefined when it is malformed (no query runs), unknown,
 * past its end, or its traveler is gone. One read; the first one more than 24 hours after the last
 * renewal also moves the end forward, and the update's own condition lets only one of several
 * requests at once do it.
 */
export async function sessionUser(db: Db, value: string): Promise<string | undefined> {
  if (!SESSION_VALUE.test(value)) return undefined;
  const isLive = gt(authSession.expiresAt, sql`now()`);
  const isDue = sql<boolean>`${authSession.lastRenewedAt} < now() - ${renewAfter}`;
  const [session] = await db
    .select({ id: authSession.id, userId: userIdentity.userId, isDue })
    .from(authSession)
    .innerJoin(userIdentity, eq(userIdentity.id, authSession.identityId))
    .innerJoin(appUser, eq(appUser.id, userIdentity.userId))
    .where(and(eq(authSession.tokenHash, hashOf(value)), isLive, isNull(appUser.deletedAt)))
    .limit(1);
  if (session === undefined) return undefined;
  if (session.isDue) {
    await db
      .update(authSession)
      .set({
        lastRenewedAt: sql`now()`,
        expiresAt: sql`least(now() + ${idle}, ${authSession.createdAt} + ${longest})`,
      })
      .where(and(eq(authSession.id, session.id), isDue, isLive));
  }
  return session.userId;
}

/** Deletes the session with this value, if there is one. */
export async function endSession(db: Db, value: string): Promise<void> {
  if (!SESSION_VALUE.test(value)) return;
  await db.delete(authSession).where(eq(authSession.tokenHash, hashOf(value)));
}
