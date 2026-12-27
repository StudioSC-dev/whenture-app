import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DEV_ISSUER } from "../../dev/issuer.ts";
import type { Profile } from "../../src/app.ts";
import { insertUser, type RunningApi, runApi } from "../helpers.ts";
import { type Harness, harness, newKey, seedFile } from "../trips/harness.ts";
import { download, formOf, PDF, PNG, tripWithBooking, upload } from "./harness.ts";

/* AC9: files off, and the disk store in a running process. Bad settings are in boot.test.ts. */

describe.each<Profile>(["home", "cloud"])("settings: files off under %s", (profile) => {
  let h: Harness;
  beforeAll(() => {
    h = harness({ profile, files: null });
  });
  afterAll(async () => {
    await h.close();
  });

  it("both routes are 404, the list still shows a file, and file.remove still works", async () => {
    const alice = await h.user();
    const at = await tripWithBooking(h, alice);
    const { id } = await seedFile(h, at.tripId, at.bookingId);
    expect((await upload(h, alice, at)).status).toBe(404);
    expect((await download(h, alice, at.tripId, id)).status).toBe(404);
    const listed = async () => (await h.bookings(alice, at.tripId))[0]?.files.map((f) => f.id);
    expect(await listed()).toEqual([id]);
    await h.apply(alice, at.tripId, [{ type: "file.remove", fileId: id }]);
    expect(await listed()).toEqual([]);
  });
});

describe("settings: the fs store", () => {
  let api: RunningApi;
  let h: Harness;
  let root = "";
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "whenture-files-"));
    h = harness();
    api = await runApi(inject("db").apiUrl, { FILES_STORE: "fs", FILES_FS_ROOT: root });
  });
  afterAll(async () => {
    await api?.stop();
    await h.close();
    await rm(root, { recursive: true, force: true });
  });

  /** A booking of a new person, and how to send requests to the running process as them. */
  async function signedIn() {
    const subject = `sub-files-${randomBytes(6).toString("hex")}`;
    const id = await insertUser(h.owner, { issuer: DEV_ISSUER, subject });
    const owner = await h.user();
    const at = await tripWithBooking(h, owner);
    await h.addMember(at.tripId, { id, token: "" }, "admin");
    const trip = `${api.base}/v1/trips/${at.tripId}`;
    const bearer = await api.bearer(subject);
    return { at, trip, bearer, filesUrl: `${trip}/bookings/${at.bookingId}/files` };
  }

  it("stores a file under the root, returns it over the wire and deletes it", async () => {
    expect(api.listening.files).toBe("fs");
    const { at, trip, bearer, filesUrl } = await signedIn();
    const sent = await fetch(filesUrl, {
      method: "POST",
      headers: { ...bearer, "Idempotency-Key": newKey() },
      body: formOf({ bytes: PNG, name: "予約.png" }),
    });
    expect(sent.status).toBe(201);
    const { file } = (await sent.json()) as { file: { id: string; name: string } };
    expect(file.name).toBe("予約.png");
    const stored = join(root, "booking-files", at.tripId);
    expect(await readdir(stored)).toHaveLength(1);

    const back = await fetch(`${trip}/files/${file.id}`, { headers: bearer });
    expect(back.status).toBe(200);
    expect(new Uint8Array(await back.arrayBuffer())).toEqual(PNG);
    expect(back.headers.get("Content-Length")).toBe(String(PNG.byteLength));
    expect(back.headers.get("ETag")).toBeNull();
    expect(back.headers.get("Content-Disposition")).toBe(
      `attachment; filename="__.png"; filename*=UTF-8''%E4%BA%88%E7%B4%84.png`,
    );

    const removed = await fetch(`${trip}/changes`, {
      method: "POST",
      headers: { ...bearer, "Idempotency-Key": newKey(), "Content-Type": "application/json" },
      body: JSON.stringify({ changes: [{ type: "file.remove", fileId: file.id }] }),
    });
    expect(removed.status).toBe(200);
    await expect.poll(async () => await readdir(stored)).toEqual([]);
  });

  it("a body over the limit is answered with 400 on a real connection, and the next one works", async () => {
    const { bearer, filesUrl } = await signedIn();
    const post = (bytes: Uint8Array<ArrayBuffer>) =>
      fetch(filesUrl, {
        method: "POST",
        headers: { ...bearer, "Idempotency-Key": newKey() },
        body: formOf({ bytes }),
      });
    const big = new Uint8Array(12 * 1024 * 1024);
    big.set(PDF);
    expect((await post(big)).status).toBe(400);
    expect((await post(PDF)).status).toBe(201);
  });
});
