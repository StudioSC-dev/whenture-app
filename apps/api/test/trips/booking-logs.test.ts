import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errors, onError } from "../../src/middleware/errors.ts";
import { requestLog } from "../../src/middleware/logging.ts";
import type { ApiEnv } from "../../src/types.ts";
import { captureLog } from "../helpers.ts";
import { bookingAdd, type Harness, harness, type TestUser, tokyoKyoto } from "./harness.ts";

/* STU-932 AC11: no codes in logs. */

const IN_MESSAGE = "marker-in-message";
const IN_DETAIL = "marker-in-detail";
const FAKE_FRAME = "at fakeFrame (/opt/fake-frame.js:1:1)";

let h: Harness;
let alice: TestUser;

beforeAll(async () => {
  h = harness();
  alice = await h.user();
});

afterAll(async () => {
  await h.close();
});

type LoggedError = { type: string; code?: string; frames: string[] };
type Line = { level: number; err?: unknown };

const linesOf = (text: string) =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Line);

/** The one error line of a log. */
function errorLine(text: string): Line {
  const found = linesOf(text).filter((line) => line.level >= 50);
  expect(found).toHaveLength(1);
  return found[0] as Line;
}

/** Checks that a logged chain holds nothing but class names, codes and real stack frames. */
function expectOnlyFrames(err: unknown, chain: { type: string; code?: string }[]): void {
  const logged = err as LoggedError[];
  expect(logged.map(({ frames: _frames, ...rest }) => rest)).toEqual(chain);
  for (const entry of logged) {
    expect(Object.keys(entry).filter((k) => !["type", "code", "frames"].includes(k))).toEqual([]);
    for (const frame of entry.frames)
      expect(frame).toMatch(/^at \S.*(:\d+:\d+\)?|\(<anonymous>\))$/);
  }
  expect(
    logged
      .flatMap((e) => e.frames)
      .some((f) => /(file|node):.*:\d+:\d+/.test(f) || /\.(ts|js):\d+:\d+/.test(f)),
  ).toBe(true);
}

/** The log of one request whose handler throws `error`. */
async function logOfThrown(error: Error): Promise<string> {
  const logs = captureLog();
  const app = new Hono<ApiEnv>();
  app.use(requestLog(logs.log, () => 0));
  app.use(errors());
  app.onError(onError);
  app.get("/", () => {
    throw error;
  });
  expect((await app.request("/")).status).toBe(500);
  return logs.text();
}

/** A real error from Postgres, with the markers in its message and its detail. */
async function postgresError(): Promise<Error> {
  try {
    await h.db.$client.unsafe(
      `DO $$ BEGIN RAISE EXCEPTION E'${IN_MESSAGE}\\n    ${FAKE_FRAME}' USING DETAIL = '${IN_DETAIL}'; END $$`,
    );
  } catch (error) {
    return error as Error;
  }
  throw new Error("Postgres raised nothing");
}

function expectNoMarkers(text: string): void {
  for (const marker of [IN_MESSAGE, IN_DETAIL, "fakeFrame", "fake-frame"]) {
    expect(text).not.toContain(marker);
  }
}

describe("no codes in logs", () => {
  it("a failed booking insert logs class names, the code and frames, and no value", async () => {
    const tripId = await h.createTrip(alice, tokyoKyoto());
    const secrets = {
      title: "title-secret",
      confirmationCode: "code-secret",
      note: "note-secret",
      provider: `provider-secret\n    ${FAKE_FRAME}`,
    };
    const name = `booking_logs_${tripId.replaceAll("-", "")}`;
    await h.owner.unsafe(`
      CREATE FUNCTION app.${name}() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION '${IN_MESSAGE}' USING DETAIL = '${IN_DETAIL}'; END $$;
      CREATE TRIGGER ${name} BEFORE INSERT ON app.booking FOR EACH ROW
        WHEN (NEW.trip_id = '${tripId}') EXECUTE FUNCTION app.${name}();`);
    const start = h.logText().length;
    try {
      const reply = await h.change(alice, tripId, [bookingAdd("flight", secrets)]);
      expect(reply.status).toBe(500);
      expect(JSON.stringify(reply.body)).not.toMatch(/secret|marker/);
    } finally {
      await h.owner.unsafe(`DROP FUNCTION app.${name}() CASCADE`);
    }
    const text = h.logText().slice(start);
    expectOnlyFrames(errorLine(text).err, [
      { type: "DrizzleQueryError" },
      { type: "PostgresError", code: "P0001" },
    ]);
    expectNoMarkers(text);
    expect(text).not.toMatch(/secret|MNL|HND|Asia/);
  });

  it.each([
    ["details that fail the check", `details || '{"paid":"paid-secret"}'::jsonb`, 1],
    ["details of another version", "details", 2],
  ])(
    "a booking with %s makes the read a 500 that logs only its id",
    async (_what, details, version) => {
      const tripId = await h.createTrip(alice, tokyoKyoto());
      const add = bookingAdd("flight", {
        title: "title-secret",
        confirmationCode: "code-secret",
        provider: "provider-secret",
        note: "note-secret",
      });
      await h.apply(alice, tripId, [add]);
      await h.owner.unsafe(
        `UPDATE app.booking SET details = ${details}, details_version = ${version} WHERE id = $1`,
        [add.id],
      );
      for (const send of [
        () => h.call(alice, "GET", `/v1/trips/${tripId}/bookings`),
        () => h.change(alice, tripId, [{ type: "booking.update", bookingId: add.id, paid: true }]),
      ]) {
        const start = h.logText().length;
        const reply = await send();
        expect([reply.status, reply.body.code]).toEqual([500, "internal"]);
        const text = h.logText().slice(start);
        expect(JSON.stringify(errorLine(text).err)).toContain(add.id);
        expect(text).not.toMatch(/secret|MNL|HND|Asia/);
      }
      // It can still be removed.
      await h.apply(alice, tripId, [{ type: "booking.remove", bookingId: add.id }]);
    },
  );

  it("a Postgres error thrown directly, or as the cause of a plain Error, logs no value", async () => {
    const direct = await logOfThrown(await postgresError());
    expectOnlyFrames(errorLine(direct).err, [{ type: "PostgresError", code: "P0001" }]);
    expectNoMarkers(direct);

    const wrapped = await logOfThrown(
      new Error(`wrapper-secret\n    ${FAKE_FRAME}`, { cause: await postgresError() }),
    );
    expectOnlyFrames(errorLine(wrapped).err, [
      { type: "Error" },
      { type: "PostgresError", code: "P0001" },
    ]);
    expectNoMarkers(wrapped);
    expect(wrapped).not.toContain("wrapper-secret");
  });

  it("a Postgres error behind a plain object, and a cycle of causes, log no value", async () => {
    const error = await postgresError();
    const holder = { name: "holder-secret", code: "holder-code-secret", cause: error };
    const outer = new Error("outer-secret", { cause: holder });
    // Back to the start: the walk must end, and log each error once.
    error.cause = outer;
    const text = await logOfThrown(outer);
    expectOnlyFrames(errorLine(text).err, [
      { type: "Error" },
      { type: "PostgresError", code: "P0001" },
    ]);
    expectNoMarkers(text);
    expect(text).not.toContain("secret");

    // A plain object that is its own cause, with no database error: logged as before.
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    const plain = await logOfThrown(new Error("a plain failure", { cause: loop }));
    expect((errorLine(plain).err as { message: string }).message).toContain("a plain failure");
  });

  it("logs no frames when the message is not in the stack", async () => {
    const error = await postgresError();
    // V8 writes a stack's first line, the message, when the stack is first read: read it first.
    expect(error.stack).toContain(IN_MESSAGE);
    error.message = "changed-secret";
    const text = await logOfThrown(error);
    expect(errorLine(text).err).toEqual([{ type: "PostgresError", code: "P0001", frames: [] }]);
    expectNoMarkers(text);
    expect(text).not.toContain("changed-secret");
  });

  it("any other error still logs its message", async () => {
    const text = await logOfThrown(new Error("a plain failure", { cause: new Error("its cause") }));
    const err = errorLine(text).err as { type: string; message: string; stack: string };
    expect(err.type).toBe("Error");
    expect(err.message).toContain("a plain failure");
    expect(err.stack).toContain("booking-logs.test.ts");
  });
});
