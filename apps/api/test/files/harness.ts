import { BookingFileResponse } from "@whenture/contracts";
import { MemoryBlobStore } from "@whenture/ports/fakes";
import { expect, vi } from "vitest";
import {
  bookingAdd,
  type Harness,
  keyCount,
  newId,
  newKey,
  PDF,
  type Reply,
  type TestUser,
  tripState,
} from "../trips/harness.ts";

/* What the file scenarios share: a store that tells, upload and download requests, file bytes. */

type Call = "put" | "get" | "delete";

/** An in-memory store that records every call, and runs `before[call]` ahead of it when set. */
export class TestStore extends MemoryBlobStore {
  readonly calls: [call: Call, key: string][] = [];
  before: Partial<Record<Call, (key: string) => Promise<void> | void>> = {};

  async #called(call: Call, key: string): Promise<void> {
    this.calls.push([call, key]);
    await this.before[call]?.(key);
  }

  override async put(...args: Parameters<MemoryBlobStore["put"]>): Promise<void> {
    await this.#called("put", args[0]);
    await super.put(...args);
  }

  override async get(key: string): Promise<Uint8Array | null> {
    await this.#called("get", key);
    return await super.get(key);
  }

  override async delete(key: string): Promise<void> {
    await this.#called("delete", key);
    await super.delete(key);
  }

  /** The keys of every object, sorted. */
  async keys(): Promise<string[]> {
    const keys: string[] = [];
    for await (const key of this.list("")) keys.push(key);
    return keys;
  }

  /** The keys `call` was called with, in order. */
  called(call: Call): string[] {
    return this.calls.filter(([name]) => name === call).map(([, key]) => key);
  }
}

/** A store call that never ends. */
export const never = () => new Promise<void>(() => {});

const text = new TextEncoder();
const bytes = (...parts: (number[] | string)[]) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...text.encode(p)] : p)));

export { PDF };
export const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], "JFIF");
export const PNG = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "IHDR", [0, 255, 13]);

export type UploadFields = {
  id?: string;
  bytes?: Uint8Array<ArrayBuffer>;
  name?: string;
  type?: string;
  key?: string;
};

export function formOf(fields: UploadFields = {}): FormData {
  const form = new FormData();
  form.append("id", fields.id ?? newId());
  const type = fields.type ?? "application/octet-stream";
  form.append("file", new File([fields.bytes ?? PDF], fields.name ?? "ticket.pdf", { type }));
  return form;
}

/** `POST …/files` with any body; `headers` adds to the bearer and the key. */
export async function postBody(
  h: Harness,
  user: TestUser | null,
  path: { tripId: string; bookingId: string },
  body: BodyInit,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const res = await h.app.request(`/v1/trips/${path.tripId}/bookings/${path.bookingId}/files`, {
    method: "POST",
    headers: {
      ...(user === null ? {} : { Authorization: `Bearer ${user.token}` }),
      "Idempotency-Key": newKey(),
      ...headers,
    },
    body,
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

/** One upload, as a browser sends it. */
export async function upload(
  h: Harness,
  user: TestUser | null,
  path: { tripId: string; bookingId: string },
  fields: UploadFields = {},
): Promise<Reply> {
  const headers: Record<string, string> =
    fields.key === undefined ? {} : { "Idempotency-Key": fields.key };
  return await postBody(h, user, path, formOf(fields), headers);
}

/** `upload`, expecting 201; returns the answer. */
export async function uploaded(
  h: Harness,
  user: TestUser,
  path: { tripId: string; bookingId: string },
  fields: UploadFields = {},
): Promise<BookingFileResponse> {
  const reply = await upload(h, user, path, fields);
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return BookingFileResponse.strict().parse(reply.body);
}

export async function download(
  h: Harness,
  user: TestUser | null,
  tripId: string,
  fileId: string,
  headers: Record<string, string> = {},
) {
  const res = await h.app.request(`/v1/trips/${tripId}/files/${fileId}`, {
    headers: { ...(user === null ? {} : { Authorization: `Bearer ${user.token}` }), ...headers },
  });
  return {
    status: res.status,
    headers: res.headers,
    bytes: new Uint8Array(await res.arrayBuffer()),
  };
}

/** The parsed JSON of a download that was refused. */
export const problemOf = (reply: { bytes: Uint8Array }) =>
  JSON.parse(new TextDecoder().decode(reply.bytes)) as Record<string, unknown>;

/** The one body of every 404 about a trip, a booking or a file. */
export const NO_SUCH_TRIP = {
  type: "about:blank",
  title: "Not Found",
  status: 404,
  detail: "No such trip",
  code: "not_found",
};

/** A new trip of `user` with one live booking. */
export async function tripWithBooking(
  h: Harness,
  user: TestUser,
  type: Parameters<typeof bookingAdd>[0] = "flight",
) {
  const tripId = await h.createTrip(user);
  const booking = bookingAdd(type);
  await h.apply(user, tripId, [booking]);
  return { tripId, bookingId: booking.id };
}

/** Everything a refused request must leave as it was. */
export async function stateOf(h: Harness, store: TestStore, user: TestUser, tripId: string) {
  return {
    trip: await tripState(h.owner, tripId),
    keys: await keyCount(h.owner, user.id),
    objects: await store.keys(),
  };
}

/** Runs `request` and checks its status, and that it wrote nothing: no row, key, version or object. */
export async function expectNothingWritten(
  h: Harness,
  store: TestStore,
  user: TestUser,
  tripId: string,
  status: number,
  request: () => Promise<Reply>,
): Promise<Reply> {
  const before = await stateOf(h, store, user, tripId);
  const reply = await request();
  expect(reply.status, JSON.stringify(reply.body)).toBe(status);
  // The delete of an object comes after the answer.
  await vi.waitFor(async () => expect(await stateOf(h, store, user, tripId)).toEqual(before));
  return reply;
}

/** Long enough for the work that follows an answer to have started. */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
