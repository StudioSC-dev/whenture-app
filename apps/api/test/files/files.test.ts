import { createHash } from "node:crypto";
import { MAX_FILE_BYTES } from "@whenture/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dataQueries,
  type Harness,
  harness,
  newId,
  newKey,
  seedFile,
  type TestUser,
  tripState,
} from "../trips/harness.ts";
import {
  download,
  expectNothingWritten,
  formOf,
  JPEG,
  NO_SUCH_TRIP,
  PDF,
  PNG,
  postBody,
  problemOf,
  settle,
  stateOf,
  TestStore,
  tripWithBooking,
  upload,
  uploaded,
} from "./harness.ts";

/* AC1 to AC5: uploading, listing and downloading the files of a booking. */

let h: Harness;
let store: TestStore;
let alice: TestUser;

beforeAll(async () => {
  store = new TestStore();
  h = harness({ files: store });
  alice = await h.user();
});

beforeEach(() => {
  store.calls.length = 0;
  store.before = {};
});

afterAll(async () => {
  await h.close();
});

/** `%PDF-` and then zeros, `size` bytes in all. */
function pdfOf(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode("%PDF-"));
  return bytes;
}

const filesOf = async (user: TestUser, at: { tripId: string; bookingId: string }) =>
  (await h.bookings(user, at.tripId)).find((b) => b.id === at.bookingId)?.files;

/** The live and removed files of a booking, as stored. */
const rowsOf = async (bookingId: string) =>
  await h.owner<Record<string, unknown>[]>`
    SELECT id, trip_id, booking_id, owner_user_id, kind, title, r2_key, mime, size_bytes::int,
           sha256, sensitivity, source, client_encrypted, deleted_at
      FROM app.document WHERE booking_id = ${bookingId} ORDER BY created_at, id`;

describe("a file comes back as it was sent", () => {
  it("a PDF, a JPEG and a PNG upload, list oldest first and download byte for byte", async () => {
    const at = await tripWithBooking(h, alice);
    const bare = await tripWithBooking(h, alice);
    const sent = [
      { bytes: PDF, name: "ticket.pdf", type: "application/pdf" },
      { bytes: JPEG, name: "photo.jpg", type: "image/jpeg" },
      { bytes: PNG, name: "screen.png", type: "image/png" },
    ];
    const answers = [];
    for (const [i, file] of sent.entries()) {
      const id = newId();
      const before = Date.now();
      const answer = await uploaded(h, alice, at, { id, ...file });
      expect(answer).toEqual({
        tripId: at.tripId,
        tripVersion: 3 + i,
        file: {
          id,
          name: file.name,
          contentType: file.type,
          sizeBytes: file.bytes.byteLength,
          addedAt: expect.stringMatching(/Z$/),
        },
      });
      expect(Math.abs(Date.parse(answer.file.addedAt) - before)).toBeLessThan(60_000);
      answers.push(answer.file);
      const back = await download(h, alice, at.tripId, id);
      expect(back.status).toBe(200);
      expect(back.headers.get("Content-Type")).toBe(file.type);
      expect(back.bytes).toEqual(file.bytes);
    }
    expect(await filesOf(alice, at)).toEqual(answers);
    expect(await filesOf(alice, bare)).toEqual([]);
    expect((await h.itinerary(alice, at.tripId)).trip.version).toBe(5);
  });

  it("two files of one moment are in id order", async () => {
    const at = await tripWithBooking(h, alice);
    const [low, high] = [newId(), newId()];
    for (const id of [high, low]) await uploaded(h, alice, at, { id });
    await h.owner`UPDATE app.document SET created_at = '2027-01-01' WHERE booking_id = ${at.bookingId}`;
    expect((await filesOf(alice, at))?.map((f) => f.id)).toEqual([low, high]);
  });

  it.each([
    ["flight", "ticket", PDF, "application/pdf"],
    ["train", "ticket", PDF, "application/pdf"],
    ["hotel", "hotel", JPEG, "image/jpeg"],
    ["restaurant", "other", PNG, "image/png"],
  ] as const)("the row of a file on a %s booking", async (type, kind, bytes, mime) => {
    const at = await tripWithBooking(h, alice, type);
    const { file } = await uploaded(h, alice, at, { bytes, name: "the file" });
    const rows = await rowsOf(at.bookingId);
    expect(rows).toEqual([
      {
        id: file.id,
        trip_id: at.tripId,
        booking_id: at.bookingId,
        owner_user_id: null,
        kind,
        title: "the file",
        r2_key: expect.stringMatching(
          `^booking-files/${at.tripId}/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`,
        ),
        mime,
        size_bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        sensitivity: "normal",
        source: "upload",
        client_encrypted: false,
        deleted_at: null,
      },
    ]);
    expect(rows[0]?.r2_key).not.toContain(file.id);
    expect(store.contentTypeOf(rows[0]?.r2_key as string)).toBe(mime);
  });

  it("a file on a stored car booking, which only an import creates, is of kind other", async () => {
    const at = await tripWithBooking(h, alice, "other");
    await h.owner`UPDATE app.booking SET type = 'car' WHERE id = ${at.bookingId}`;
    const { file } = await uploaded(h, alice, at);
    expect(await rowsOf(at.bookingId)).toMatchObject([{ id: file.id, kind: "other" }]);
  });

  it("ids in the path and the form may be in upper case", async () => {
    const { tripId, bookingId } = await tripWithBooking(h, alice);
    const id = newId();
    const upper = { tripId: tripId.toUpperCase(), bookingId: bookingId.toUpperCase() };
    const answer = await uploaded(h, alice, upper, { id: id.toUpperCase() });
    expect(answer).toMatchObject({ tripId, file: { id } });
    expect((await download(h, alice, upper.tripId, id.toUpperCase())).status).toBe(200);
    expect((await h.change(alice, upper.tripId, [remove(id.toUpperCase())])).status).toBe(200);
  });

  it("the bookings read still sends two statements in all", async () => {
    const at = await tripWithBooking(h, alice);
    for (let i = 0; i < 3; i++) await uploaded(h, alice, at);
    h.resetQueries();
    expect(await filesOf(alice, at)).toHaveLength(3);
    expect(dataQueries(h.queries)).toHaveLength(2);
  });
});

const remove = (fileId: string) => ({ type: "file.remove", fileId });

describe("accepted file signatures and sizes", () => {
  let at: { tripId: string; bookingId: string };
  beforeAll(async () => {
    at = await tripWithBooking(h, alice);
  });

  /** Refused with `status`, writing nothing and without a call to the store. */
  async function refused(status: number, request: () => ReturnType<typeof upload>) {
    store.calls.length = 0;
    const reply = await expectNothingWritten(h, store, alice, at.tripId, status, request);
    expect(store.calls).toEqual([]);
    return reply;
  }
  const badRequest = async (request: () => ReturnType<typeof upload>) =>
    expect((await refused(400, request)).body.code).toBe("invalid_request");

  it("the first bytes decide the type, not the name or the type it is sent with", async () => {
    const html = new TextEncoder().encode("<html><script>alert(1)</script></html>");
    await badRequest(() =>
      upload(h, alice, at, { bytes: html, name: "ticket.pdf", type: "application/pdf" }),
    );
    for (const whole of [PDF.slice(0, 5), JPEG.slice(0, 3), PNG.slice(0, 8)]) {
      await badRequest(() => upload(h, alice, at, { bytes: whole.slice(0, -1) }));
      await badRequest(() => upload(h, alice, at, { bytes: new Uint8Array([0, ...whole]) }));
    }
    const { file } = await uploaded(h, alice, at, {
      bytes: PNG,
      name: "page.html",
      type: "text/html",
    });
    expect(file.contentType).toBe("image/png");
    const back = await download(h, alice, at.tripId, file.id);
    expect(back.headers.get("Content-Type")).toBe("image/png");
    expect(back.bytes).toEqual(PNG);
  });

  it("10,485,760 bytes is accepted and one more is 400", async () => {
    expect(MAX_FILE_BYTES).toBe(10_485_760);
    const largest = pdfOf(MAX_FILE_BYTES);
    const { file } = await uploaded(h, alice, at, { bytes: largest });
    expect(file.sizeBytes).toBe(MAX_FILE_BYTES);
    const back = await download(h, alice, at.tripId, file.id);
    expect(back.headers.get("Content-Length")).toBe("10485760");
    expect(Buffer.compare(back.bytes, largest)).toBe(0);
    await badRequest(() => upload(h, alice, at, { bytes: pdfOf(MAX_FILE_BYTES + 1) }));
  });

  it.each([
    ["with no Content-Length", {}],
    ["that claims 10 bytes", { "Content-Length": "10" }],
  ])("an endless body %s is read to the limit and no further", async (_name, length) => {
    const boundary = "----endless";
    const CHUNK = 16 * 1024;
    let read = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n%PDF-`;
          const chunk = new Uint8Array(CHUNK);
          if (read === 0) chunk.set(new TextEncoder().encode(head));
          read += CHUNK;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    await badRequest(() =>
      postBody(h, alice, at, body, {
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        ...length,
      }),
    );
    // The chunk that passed the limit is the last one asked for.
    expect(read).toBe(MAX_FILE_BYTES + 64 * 1024 + CHUNK);
    expect(cancelled).toBe(true);
  });

  it("an empty file, a missing, repeated or extra part, a malformed id and a broken form are 400", async () => {
    await badRequest(() => upload(h, alice, at, { bytes: new Uint8Array() }));
    const forms: Record<string, (form: FormData) => void> = {
      "no id": (form) => form.delete("id"),
      "no file": (form) => form.delete("file"),
      "two ids": (form) => form.append("id", newId()),
      "two files": (form) => form.append("file", new File([PDF], "b.pdf")),
      "another text part": (form) => form.append("note", "for the desk"),
      "another file part": (form) => form.append("photo", new File([PDF], "b.pdf")),
      "an id that is no UUID": (form) => form.set("id", "ticket"),
      "a UUID v4": (form) => form.set("id", crypto.randomUUID()),
      "a file for an id": (form) => form.set("id", new File([newId()], "id")),
      "text for a file": (form) => form.set("file", "%PDF-1.7"),
    };
    for (const change of Object.values(forms)) {
      const form = formOf();
      change(form);
      await badRequest(() => postBody(h, alice, at, form));
    }
    const multipart = { "Content-Type": "multipart/form-data; boundary=x" };
    await badRequest(() => postBody(h, alice, at, "no form at all", multipart));
    await badRequest(() => postBody(h, alice, at, "--x\r\nContent-Dispo", multipart));
    await badRequest(() => postBody(h, alice, at, "", multipart));
    await badRequest(() =>
      postBody(h, alice, at, JSON.stringify({ id: newId() }), {
        "Content-Type": "application/json",
      }),
    );
    const broken = new ReadableStream({
      pull(controller) {
        controller.error(new Error("the connection is gone"));
      },
    });
    await badRequest(() => postBody(h, alice, at, broken, multipart));
    await badRequest(() => postBody(h, alice, { ...at, bookingId: "ticket" }, formOf()));
  });

  it("without an Idempotency-Key it is 400 idempotency_key_required", async () => {
    const reply = await refused(400, () =>
      postBody(h, alice, at, formOf(), { "Idempotency-Key": "" }),
    );
    expect(reply.body.code).toBe("idempotency_key_required");
  });

  it("the 11th live file is 409, and is accepted after one is removed", async () => {
    const full = await tripWithBooking(h, alice);
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push((await uploaded(h, alice, full)).file.id);
    const eleventh = () => upload(h, alice, full);
    const reply = await expectNothingWritten(h, store, alice, full.tripId, 409, eleventh);
    expect(reply.body.code).toBe("conflict");
    await h.apply(alice, full.tripId, [remove(ids[4] as string)]);
    expect((await eleventh()).status).toBe(201);
    expect(await filesOf(alice, full)).toHaveLength(10);
  });
});

describe("safe names and headers", () => {
  const RLO = "\u202e";

  it.each([
    ["a path and a direction mark", `..\\a/b${RLO}gnp.pdf`, "bgnp.pdf"],
    ["a quote and a line break", 'a"b\r\nc 予約.pdf', 'a"bc 予約.pdf'],
    ["300 emoji", "🎫".repeat(300), "🎫".repeat(200)],
    ["only control characters", "\u0000\u0007\u009f\n", "file.pdf"],
    ["only a path", "a/b/", "file.pdf"],
    ["spaces around it", "  a b.pdf \t", "a b.pdf"],
    ["every direction mark", "a\u061c\u200e\u200f\u202a\u202d\u2066\u2069b", "ab"],
  ])("%s", async (_name, sent, title) => {
    const at = await tripWithBooking(h, alice);
    const { file } = await uploaded(h, alice, at, { name: sent });
    expect(file.name).toBe(title);
    expect((await rowsOf(at.bookingId))[0]?.title).toBe(title);
    expect((await rowsOf(at.bookingId))[0]?.r2_key).toMatch(
      /^booking-files\/[0-9a-f-]+\/[0-9a-f-]+$/,
    );
  });

  it("a file with no usable name is named after its type", async () => {
    const at = await tripWithBooking(h, alice);
    expect((await uploaded(h, alice, at, { name: "/", bytes: JPEG })).file.name).toBe("file.jpg");
    expect((await uploaded(h, alice, at, { name: "/", bytes: PNG })).file.name).toBe("file.png");
  });

  it("a download sends exactly these headers, and the name twice on one line", async () => {
    const at = await tripWithBooking(h, alice);
    const { file } = await uploaded(h, alice, at, { name: 'a"b\r\nc 予約.pdf' });
    const back = await download(h, alice, at.tripId, file.id);
    const {
      "x-request-id": requestId,
      "server-timing": timing,
      ...headers
    } = Object.fromEntries(back.headers);
    expect(requestId).toBeDefined();
    expect(timing).toBeDefined();
    expect(headers).toEqual({
      "content-type": "application/pdf",
      "content-length": String(PDF.byteLength),
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, no-store",
      "content-disposition": `attachment; filename="a_bc __.pdf"; filename*=UTF-8''a%22bc%20%E4%BA%88%E7%B4%84.pdf`,
    });
    const encoded = headers["content-disposition"]?.split("filename*=UTF-8''")[1] ?? "";
    expect(decodeURIComponent(encoded)).toBe('a"bc 予約.pdf');
  });

  it("characters with a meaning in the header are never sent as they are", async () => {
    const at = await tripWithBooking(h, alice);
    const { file } = await uploaded(h, alice, at, { name: "100%41 (it's) *;b.pdf" });
    const back = await download(h, alice, at.tripId, file.id);
    expect(back.headers.get("Content-Disposition")).toBe(
      `attachment; filename="100_41 (it's) *;b.pdf"; filename*=UTF-8''100%2541%20%28it%27s%29%20%2A%3Bb.pdf`,
    );
  });

  it("never answers 304 and has no ETag", async () => {
    const at = await tripWithBooking(h, alice);
    const { file } = await uploaded(h, alice, at);
    const back = await download(h, alice, at.tripId, file.id, { "If-None-Match": "*" });
    expect(back.status).toBe(200);
    expect(back.bytes).toEqual(PDF);
    expect(back.headers.get("ETag")).toBeNull();
  });
});

describe("who can add, open and remove", () => {
  /** A new person, on the trip with `role`. */
  async function member(tripId: string, role: string): Promise<TestUser> {
    const user = await h.user();
    await h.addMember(tripId, user, role);
    return user;
  }

  it.each(["admin", "co_admin"])("an %s uploads, opens and removes", async (role) => {
    const at = await tripWithBooking(h, alice);
    const user = await member(at.tripId, role);
    const { file } = await uploaded(h, user, at);
    expect((await download(h, user, at.tripId, file.id)).status).toBe(200);
    expect((await h.change(user, at.tripId, [remove(file.id)])).status).toBe(200);
  });

  it.each(["traveler", "viewer"])("a %s opens, and gets 403 on the rest", async (role) => {
    const at = await tripWithBooking(h, alice);
    const { file } = await uploaded(h, alice, at);
    const user = await member(at.tripId, role);
    expect((await download(h, user, at.tripId, file.id)).bytes).toEqual(PDF);
    store.calls.length = 0;
    const requests = [
      () => upload(h, user, at),
      () => h.change(user, at.tripId, [remove(file.id)]),
    ];
    for (const request of requests) {
      const reply = await expectNothingWritten(h, store, user, at.tripId, 403, request);
      expect(reply.body.code).toBe("forbidden");
    }
    expect(store.calls).toEqual([]);
  });

  it("no bearer is 401", async () => {
    const at = await tripWithBooking(h, alice);
    const { file } = await uploaded(h, alice, at);
    store.calls.length = 0;
    expect((await upload(h, null, at)).status).toBe(401);
    expect((await download(h, null, at.tripId, file.id)).status).toBe(401);
    expect(
      (await h.call(null, "POST", `/v1/trips/${at.tripId}/changes`, { changes: [remove(file.id)] }))
        .status,
    ).toBe(401);
    expect(store.calls).toEqual([]);
  });

  /** An upload, a download and a removal are each the 404 of an unknown trip, and reach no store. */
  async function expectNotFound(
    user: TestUser,
    tripId: string,
    { bookingId, fileId }: { bookingId?: string; fileId?: string },
  ) {
    store.calls.length = 0;
    const replies: [number, unknown][] = [];
    if (bookingId !== undefined) {
      const reply = await upload(h, user, { tripId, bookingId });
      expect(reply.headers.get("Content-Type")).toBe("application/problem+json");
      replies.push([reply.status, reply.body]);
    }
    if (fileId !== undefined) {
      const opened = await download(h, user, tripId, fileId);
      replies.push([opened.status, problemOf(opened)]);
      const removed = await h.change(user, tripId, [remove(fileId)]);
      replies.push([removed.status, removed.body]);
    }
    expect(replies).toEqual(replies.map(() => [404, NO_SUCH_TRIP]));
    await settle();
    expect(store.calls).toEqual([]);
  }

  it("an unknown trip and a trip of others are the same 404", async () => {
    const at = await tripWithBooking(h, alice);
    const { file } = await uploaded(h, alice, at);
    const stranger = await h.user();
    const before = await tripState(h.owner, at.tripId);
    await expectNotFound(stranger, at.tripId, { bookingId: at.bookingId, fileId: file.id });
    await expectNotFound(stranger, newId(), { bookingId: at.bookingId, fileId: file.id });
    await expectNotFound(alice, newId(), { bookingId: at.bookingId, fileId: file.id });
    await expectNotFound(alice, at.tripId, { bookingId: newId(), fileId: newId() });
    expect(await tripState(h.owner, at.tripId)).toEqual(before);
  });

  it("an admin of both cannot reach trip B's booking or file through trip A", async () => {
    const a = await tripWithBooking(h, alice);
    const b = await tripWithBooking(h, alice);
    const { file } = await uploaded(h, alice, b);
    const before = [await tripState(h.owner, a.tripId), await tripState(h.owner, b.tripId)];
    await expectNotFound(alice, a.tripId, { bookingId: b.bookingId, fileId: file.id });
    expect([await tripState(h.owner, a.tripId), await tripState(h.owner, b.tripId)]).toEqual(
      before,
    );
  });

  it("a file that is removed, or whose booking or trip is, is a 404", async () => {
    const at = await tripWithBooking(h, alice);
    const [first, second] = [await uploaded(h, alice, at), await uploaded(h, alice, at)];
    await h.apply(alice, at.tripId, [remove(first.file.id)]);
    await settle();
    await expectNotFound(alice, at.tripId, { fileId: first.file.id });
    await h.apply(alice, at.tripId, [{ type: "booking.remove", bookingId: at.bookingId }]);
    await settle();
    await expectNotFound(alice, at.tripId, { bookingId: at.bookingId, fileId: second.file.id });

    const other = await tripWithBooking(h, alice);
    const { file } = await uploaded(h, alice, other);
    await h.apply(alice, other.tripId, [{ type: "trip.delete" }]);
    await expectNotFound(alice, other.tripId, { bookingId: other.bookingId, fileId: file.id });
  });

  it("a row that breaks one part of the condition counts as not there", async () => {
    const at = await tripWithBooking(h, alice);
    const other = await tripWithBooking(h, alice);
    const gone = await tripWithBooking(h, alice);
    const uuid = newId();
    const broken: Record<string, [string | null, Record<string, unknown>]> = {
      "an owner": [at.bookingId, { owner_user_id: alice.id }],
      sensitive: [at.bookingId, { sensitivity: "sensitive" }],
      "another source": [at.bookingId, { source: "manual" }],
      "another type": [at.bookingId, { mime: "text/html" }],
      removed: [at.bookingId, { deleted_at: new Date() }],
      "no booking": [null, {}],
      "another trip's booking": [other.bookingId, {}],
      "another trip's row": [at.bookingId, { trip_id: other.tripId }],
      "another trip's key": [at.bookingId, { r2_key: `booking-files/${other.tripId}/${uuid}` }],
      "a key with more after it": [
        at.bookingId,
        { r2_key: `booking-files/${at.tripId}/${uuid}/x` },
      ],
      "a key with more before it": [
        at.bookingId,
        { r2_key: `x/booking-files/${at.tripId}/${uuid}` },
      ],
      "a key that is no UUID": [at.bookingId, { r2_key: `booking-files/${at.tripId}/ticket` }],
      "a key that climbs": [at.bookingId, { r2_key: `booking-files/${at.tripId}/../${uuid}` }],
      "a removed booking": [
        gone.bookingId,
        { trip_id: gone.tripId, r2_key: `booking-files/${gone.tripId}/${uuid}` },
      ],
    };
    const ids: [string, string][] = [];
    for (const [name, [bookingId, fields]] of Object.entries(broken)) {
      const { id, key } = await seedFile(h, at.tripId, bookingId, fields);
      await store.put(key, PDF);
      ids.push([name, id]);
    }
    await h.owner`UPDATE app.booking SET deleted_at = now() WHERE id = ${gone.bookingId}`;
    const rows = () =>
      h.owner`SELECT * FROM app.document WHERE id IN ${h.owner(ids.map(([, id]) => id))} ORDER BY id`;
    const before = await rows();
    expect(before).toHaveLength(Object.keys(broken).length);

    for (const [name, id] of ids) {
      const tripId = name === "a removed booking" ? gone.tripId : at.tripId;
      await expectNotFound(alice, tripId, { fileId: id });
    }
    for (const trip of [at, other, gone]) {
      for (const booking of await h.bookings(alice, trip.tripId)) expect(booking.files).toEqual([]);
    }
    // None of them counts toward the 10 files, and none is removed with the booking.
    for (let i = 0; i < 10; i++) await uploaded(h, alice, at);
    expect((await upload(h, alice, at)).status).toBe(409);
    await h.apply(alice, at.tripId, [{ type: "booking.remove", bookingId: at.bookingId }]);
    expect(await rows()).toEqual(before);
  });

  it("a file on a cancelled booking still downloads", async () => {
    const at = await tripWithBooking(h, alice);
    const { file } = await uploaded(h, alice, at);
    await h.apply(alice, at.tripId, [
      { type: "booking.update", bookingId: at.bookingId, status: "cancelled" },
    ]);
    expect((await download(h, alice, at.tripId, file.id)).bytes).toEqual(PDF);
    expect(await filesOf(alice, at)).toEqual([file]);
    expect(store.called("delete")).toEqual([]);
  });
});

describe("one upload once", () => {
  const refuseAll = () => {
    const refuse = () => {
      throw new Error("the store refuses");
    };
    store.before = { put: refuse, get: refuse, delete: refuse };
    store.calls.length = 0;
  };

  it("the same request again gets the stored answer and reaches no store, also for the tenth", async () => {
    const at = await tripWithBooking(h, alice);
    const admin = await h.user();
    await h.addMember(at.tripId, admin, "admin");
    for (let i = 0; i < 9; i++) await uploaded(h, alice, at);
    const tenth = { id: newId(), key: newKey(), name: "ten.pdf" };
    const first = await upload(h, admin, at, tenth);
    expect(first.status).toBe(201);
    expect(first.headers.get("Idempotent-Replayed")).toBeNull();

    refuseAll();
    const before = await stateOf(h, store, admin, at.tripId);
    const replay = await upload(h, admin, at, { ...tenth, id: tenth.id.toUpperCase() });
    expect([replay.status, replay.body]).toEqual([201, first.body]);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    await settle();
    expect(store.calls).toEqual([]);
    expect(await stateOf(h, store, admin, at.tripId)).toEqual(before);

    // The stored answer is only for who may still upload here.
    await h.owner`UPDATE app.trip_member SET role = 'viewer'
                   WHERE trip_id = ${at.tripId} AND user_id = ${admin.id}`;
    expect((await upload(h, admin, at, tenth)).status).toBe(403);
    await h.owner`UPDATE app.trip_member SET role = 'admin'
                   WHERE trip_id = ${at.tripId} AND user_id = ${admin.id}`;
    await h.owner`UPDATE app.booking SET deleted_at = now() WHERE id = ${at.bookingId}`;
    const gone = await upload(h, admin, at, tenth);
    expect([gone.status, gone.body]).toEqual([404, NO_SUCH_TRIP]);
    expect(store.calls).toEqual([]);
  });

  it("an answer older than 24 hours is forgotten, as for every write", async () => {
    const at = await tripWithBooking(h, alice);
    const sent = { id: newId(), key: newKey() };
    await uploaded(h, alice, at, sent);
    await h.owner`UPDATE app.idempotency_key SET created_at = now() - interval '25 hours'
                   WHERE key = ${sent.key}`;
    expect((await upload(h, alice, at, sent)).status).toBe(409);
  });

  it("the same key with other bytes or another name is 422; a used id with a new key is 409", async () => {
    const at = await tripWithBooking(h, alice);
    const sent = { id: newId(), key: newKey(), name: "a.pdf" };
    await uploaded(h, alice, at, sent);
    store.calls.length = 0;
    for (const change of [{ bytes: PNG }, { name: "b.pdf" }, { id: newId() }]) {
      const reply = await expectNothingWritten(h, store, alice, at.tripId, 422, () =>
        upload(h, alice, at, { ...sent, ...change }),
      );
      expect(reply.body.code).toBe("idempotency_key_reused");
    }
    expect(store.calls).toEqual([]);
    const used = await expectNothingWritten(h, store, alice, at.tripId, 409, () =>
      upload(h, alice, at, { id: sent.id }),
    );
    expect(used.body.code).toBe("conflict");
  });

  it("two copies at the same moment leave one row and one object", async () => {
    const at = await tripWithBooking(h, alice);
    const sent = { id: newId(), key: newKey() };
    const objects = await store.keys();
    // Both have passed every check and stored their object before either writes its row.
    let arrived = 0;
    let open = () => {};
    const both = new Promise<void>((resolve) => {
      open = resolve;
    });
    store.before.put = async () => {
      arrived += 1;
      if (arrived === 2) open();
      await both;
    };
    const replies = await Promise.all([upload(h, alice, at, sent), upload(h, alice, at, sent)]);
    expect(replies.map((r) => r.status)).toEqual([201, 201]);
    expect(replies[0]?.body).toEqual(replies[1]?.body);
    expect(replies.filter((r) => r.headers.get("Idempotent-Replayed") === "true")).toHaveLength(1);
    const rows = await rowsOf(at.bookingId);
    expect(rows).toHaveLength(1);
    await vi.waitFor(async () =>
      expect(await store.keys()).toEqual([...objects, rows[0]?.r2_key].sort()),
    );
    expect(store.called("put")).toHaveLength(2);
  });

  it("two uploads at once to a booking with 9 files give one 201 and one 409", async () => {
    const at = await tripWithBooking(h, alice);
    for (let i = 0; i < 9; i++) await uploaded(h, alice, at);
    const objectsOf = async () =>
      (await store.keys()).filter((key) => key.startsWith(`booking-files/${at.tripId}/`));
    let arrived = 0;
    let open = () => {};
    const both = new Promise<void>((resolve) => {
      open = resolve;
    });
    store.before.put = async () => {
      arrived += 1;
      if (arrived === 2) open();
      await both;
    };
    const replies = await Promise.all([upload(h, alice, at), upload(h, alice, at)]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
    const rows = await rowsOf(at.bookingId);
    expect(rows).toHaveLength(10);
    await vi.waitFor(async () =>
      expect(await objectsOf()).toEqual(rows.map((row) => row.r2_key).sort()),
    );
  });
});
