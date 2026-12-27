import { createDb, type Db } from "@whenture/db";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { type Harness, harness, keyCount, newId, newKey, type TestUser } from "../trips/harness.ts";
import {
  download,
  expectNothingWritten,
  formOf,
  NO_SUCH_TRIP,
  never,
  PDF,
  postBody,
  problemOf,
  settle,
  stateOf,
  TestStore,
  tripWithBooking,
  upload,
  uploaded,
} from "./harness.ts";

/* AC6 and AC10: what a failing or slow store or database leaves behind, and what the log says. */

const LIMIT_MS = 150;

/** What the test's database does to the next transaction: nothing, or an error at its commit. */
let commit: "works" | "answers with an error" | "never happens" = "works";

function faultyDb(db: Db): Db {
  const transaction = async (run: (tx: unknown) => Promise<unknown>) => {
    const mode = commit;
    commit = "works";
    const result = await db.transaction(async (tx) => {
      const value = await run(tx);
      if (mode === "never happens") throw new Error("the connection is gone");
      return value;
    });
    if (mode === "answers with an error") throw new Error("the connection is gone");
    return result;
  };
  return new Proxy(db, {
    get: (target, name) => (name === "transaction" ? transaction : Reflect.get(target, name)),
  });
}

let db: Db;
let h: Harness;
let store: TestStore;
let alice: TestUser;

beforeAll(async () => {
  store = new TestStore();
  db = createDb(inject("db").apiUrl, { role: "api", max: 4 });
  h = harness({ db: faultyDb(db), files: store, storageLimitMs: LIMIT_MS });
  alice = await h.user();
});

beforeEach(() => {
  store.calls.length = 0;
  store.before = {};
  commit = "works";
});

afterAll(async () => {
  await h.close();
  await db.$client.end({ timeout: 5 });
});

/** Makes every insert into `app.document` for the trip fail, with the row's values in the error. */
async function failInserts(tripId: string): Promise<() => Promise<void>> {
  const name = `fail_${tripId.replaceAll("-", "")}`;
  await h.owner.unsafe(`
    CREATE FUNCTION app.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'no room for % at %', NEW.title, NEW.r2_key; END $$;
    CREATE TRIGGER ${name} BEFORE INSERT ON app.document FOR EACH ROW
      WHEN (NEW.trip_id = '${tripId}') EXECUTE FUNCTION app.${name}();`);
  return async () => {
    await h.owner.unsafe(`DROP TRIGGER ${name} ON app.document; DROP FUNCTION app.${name}();`);
  };
}

const rowCount = async (bookingId: string) => {
  const [row] = await h.owner<{ n: number }[]>`
    SELECT count(*)::int AS n FROM app.document WHERE booking_id = ${bookingId}`;
  return row?.n;
};

describe("storage and database failures", () => {
  it("when the store refuses the object the upload is 500 and writes nothing", async () => {
    const at = await tripWithBooking(h, alice);
    store.before.put = () => {
      throw new Error("refused");
    };
    const reply = await expectNothingWritten(h, store, alice, at.tripId, 500, () =>
      upload(h, alice, at),
    );
    expect(reply.body).toEqual({
      type: "about:blank",
      title: "Internal Server Error",
      status: 500,
      code: "internal",
    });
  });

  it("when put finishes after the limit the answer is already 500, and no row or key ever appears", async () => {
    const at = await tripWithBooking(h, alice);
    let finish = () => {};
    store.before.put = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    const before = await stateOf(h, store, alice, at.tripId);
    const started = performance.now();
    expect((await upload(h, alice, at)).status).toBe(500);
    expect(performance.now() - started).toBeGreaterThanOrEqual(LIMIT_MS - 5);
    finish();
    await settle();
    const after = await stateOf(h, store, alice, at.tripId);
    expect([after.trip, after.keys]).toEqual([before.trip, before.keys]);
    // The accepted gap: the one delete ran before the object arrived, and there is no second one.
    expect(store.called("delete")).toEqual(store.called("put"));
    for (const key of store.called("put")) await store.delete(key);
  });

  it("when the insert fails the object was stored first and is then deleted", async () => {
    const at = await tripWithBooking(h, alice);
    const restore = await failInserts(at.tripId);
    try {
      let stored: string[] = [];
      store.before.delete = async () => {
        stored = await store.keys();
      };
      const objects = await store.keys();
      await expectNothingWritten(h, store, alice, at.tripId, 500, () => upload(h, alice, at));
      const [key] = store.called("put");
      expect(stored).toEqual([...objects, key].sort());
      expect(store.calls).toEqual([
        ["put", key],
        ["delete", key],
      ]);
    } finally {
      await restore();
    }
  });

  it("when the answer cannot be stored the upload is undone and its object deleted", async () => {
    const at = await tripWithBooking(h, alice);
    const name = `fail_${at.tripId.replaceAll("-", "")}`;
    await h.owner.unsafe(`
      CREATE FUNCTION app.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'no'; END $$;
      CREATE TRIGGER ${name} BEFORE UPDATE ON app.idempotency_key FOR EACH ROW
        WHEN (NEW.user_id = '${alice.id}') EXECUTE FUNCTION app.${name}();`);
    try {
      await expectNothingWritten(h, store, alice, at.tripId, 500, () => upload(h, alice, at));
      expect(store.called("delete")).toEqual(store.called("put"));
    } finally {
      await h.owner.unsafe(
        `DROP TRIGGER ${name} ON app.idempotency_key; DROP FUNCTION app.${name}();`,
      );
    }
  });

  it.each([
    ["answers with an error", 1],
    ["never happens", 0],
  ] as const)(
    "when the commit %s the object stays, and the same request then gives 201",
    async (mode, rows) => {
      const at = await tripWithBooking(h, alice);
      const sent = { id: newId(), key: newKey() };
      const keys = await keyCount(h.owner, alice.id);
      commit = mode;
      expect((await upload(h, alice, at, sent)).status).toBe(500);
      await settle();
      expect(store.called("delete")).toEqual([]);
      expect(await store.keys()).toContain(store.called("put")[0]);
      expect(await rowCount(at.bookingId)).toBe(rows);
      expect(await keyCount(h.owner, alice.id)).toBe(keys + rows);

      const again = await upload(h, alice, at, sent);
      expect(again.status).toBe(201);
      expect(again.headers.get("Idempotent-Replayed")).toBe(rows === 1 ? "true" : null);
      await settle();
      expect(store.called("delete")).toEqual([]);
      expect(await rowCount(at.bookingId)).toBe(1);
      expect((await download(h, alice, at.tripId, sent.id)).bytes).toEqual(PDF);
    },
  );

  it.each([
    ["refuses", () => Promise.reject(new Error("refused"))],
    ["never ends", never],
  ])("a read that %s is 500", async (_name, get) => {
    const at = await tripWithBooking(h, alice);
    const { file } = await uploaded(h, alice, at);
    store.before.get = get;
    const reply = await download(h, alice, at.tripId, file.id);
    expect(reply.status).toBe(500);
    expect(problemOf(reply).code).toBe("internal");
    expect(reply.headers.get("Content-Disposition")).toBeNull();
  });
});

describe("nothing private in logs", () => {
  const NAME = "passport-of-jo.pdf";
  const MARKER = "CONTENTS-OF-THE-FILE";
  const bytes = new TextEncoder().encode(`%PDF-1.7 ${MARKER}`);

  /** An error of the store that says everything it knows, everywhere an error can. */
  class LoudStoreError extends Error {
    readonly key: string;
    readonly fileName = NAME;
    readonly body = bytes;
    constructor(key: string) {
      const all = `${NAME} ${key} ${MARKER}`;
      super(all, { cause: new Error(all) });
      this.name = `Loud ${all}`;
      this.key = key;
    }
  }
  const loud = (key: string) => {
    throw new LoudStoreError(key);
  };

  it("the log holds no file name, storage key or contents, whatever fails", async () => {
    const at = await tripWithBooking(h, alice);
    const send = () => upload(h, alice, at, { bytes, name: NAME });
    /** The log lines a step wrote that are about a failure. */
    const logged = async (step: () => Promise<unknown>) => {
      const from = h.logText().length;
      await step();
      await new Promise((resolve) => setTimeout(resolve, LIMIT_MS + 100));
      return h
        .logText()
        .slice(from)
        .split("\n")
        .filter((line) => line !== "")
        .map(
          (line) => JSON.parse(line) as { msg: string; fileId?: string; err?: { message: string } },
        );
    };
    const messages = (lines: Awaited<ReturnType<typeof logged>>) =>
      lines.flatMap((line) => line.err?.message ?? []);
    const { file } = await uploaded(h, alice, at, { bytes, name: NAME });
    const key = store.called("put")[0] as string;

    store.before = { put: loud };
    const failedPut = await logged(async () => expect((await send()).status).toBe(500));
    expect(messages(failedPut)).toEqual(["File storage put failed: LoudStoreError"]);

    store.before = { put: never };
    const latePut = await logged(async () => expect((await send()).status).toBe(500));
    expect(messages(latePut)).toEqual(["File storage put failed: StorageTimeout"]);

    const open = () => download(h, alice, at.tripId, file.id);
    store.before = { get: loud };
    const failedGet = await logged(async () => expect((await open()).status).toBe(500));
    expect(messages(failedGet)).toEqual(["File storage get failed: LoudStoreError"]);

    store.before = { get: never };
    const lateGet = await logged(async () => expect((await open()).status).toBe(500));
    expect(messages(lateGet)).toEqual(["File storage get failed: StorageTimeout"]);

    // A failed insert, whose own error names the file and its key, and then a failed delete.
    store.before = { delete: loud };
    const restore = await failInserts(at.tripId);
    const id = newId();
    try {
      const failedInsert = await logged(async () =>
        expect((await upload(h, alice, at, { bytes, name: NAME, id })).status).toBe(500),
      );
      expect(messages(failedInsert)).toContain("File storage delete failed: LoudStoreError");
      expect(failedInsert.find((line) => line.fileId === id)).toBeDefined();
    } finally {
      await restore();
    }

    store.before = {};
    await store.delete(key);
    const missing = await logged(async () => {
      const reply = await open();
      expect([reply.status, problemOf(reply)]).toEqual([404, NO_SUCH_TRIP]);
    });
    expect(missing.filter((line) => line.fileId === file.id)).toEqual([
      expect.objectContaining({ msg: "a file's object is missing" }),
    ]);

    const refusal = await logged(async () => {
      const html = new TextEncoder().encode(`<b>${MARKER}</b>`);
      expect((await upload(h, alice, at, { bytes: html, name: NAME })).status).toBe(400);
      const two = formOf({ bytes, name: NAME });
      two.append("id", MARKER);
      expect((await postBody(h, alice, at, two)).status).toBe(400);
    });
    expect(refusal.length).toBeGreaterThan(0);

    const log = h.logText();
    expect(log).toContain(file.id);
    for (const secret of [NAME, MARKER, "booking-files", "passport-of"]) {
      expect(log, secret).not.toContain(secret);
    }
    for (const storageKey of new Set(store.calls.map(([, called]) => called))) {
      expect(log).not.toContain(storageKey.split("/")[2]);
    }
  });

  it("a store that throws synchronously, or no error at all, is a 500 like any other", async () => {
    const at = await tripWithBooking(h, alice);
    const put = vi.spyOn(store, "put").mockImplementationOnce(() => {
      throw `${NAME}`;
    });
    try {
      expect((await upload(h, alice, at)).status).toBe(500);
      expect(h.logText()).toContain("File storage put failed: string");
      expect(h.logText()).not.toContain(NAME);
    } finally {
      put.mockRestore();
    }
  });
});
