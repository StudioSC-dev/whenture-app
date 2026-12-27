import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { crc32, deflateSync } from "node:zlib";
import type { Locator, Page, Request, Route } from "@playwright/test";
import { MAX_BOOKING_FILES, MAX_FILE_BYTES } from "@whenture/contracts";
import {
  changeIn,
  exampleTrip,
  expect,
  expectContrast,
  expectTouchable,
  isTripWrite,
  newBooking,
  type OtherDevice,
  PHONE,
  revealed,
  rewriteTrip,
  type SentFile,
  tabTo,
  test,
  trackWrites,
} from "./support.ts";

test.use(PHONE);

const FLIGHT = "Manila to Tokyo";
const SHARED = "Everyone on this trip can open these files. Keep your original too.";
const UNKNOWN = "We can't tell if this was saved";

/** A PDF's first bytes, then anything, which is all the API looks at. */
function pdf(name: string, size = 4096): SentFile {
  const buffer = Buffer.concat([Buffer.from("%PDF-1.7\n"), randomBytes(size - 9)]);
  return { name, mimeType: "application/pdf", buffer };
}

/** A real PNG in one colour, the size of a phone's screenshot unless told otherwise. */
function png(name: string, width = 390, height = 844): SentFile {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x5a)]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  const buffer = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", pixels),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return { name, mimeType: "image/png", buffer };
}

const section = (page: Page) => page.locator("section", { has: page.locator("#booking-files") });
const rows = (page: Page) => section(page).locator("li");
const addButton = (page: Page) => section(page).locator("button", { hasText: "Add file" });
const opener = (page: Page, name: string) =>
  page.getByRole("button", { name: `Open ${name}`, exact: true });
const remover = (page: Page, name: string) =>
  page.getByRole("button", { name: `Remove ${name}`, exact: true });
const dialog = (page: Page) => page.getByRole("dialog");
const inDialog = (page: Page, name: string) =>
  dialog(page).getByRole("button", { name, exact: true });
const status = (page: Page) => page.locator('main > [role="status"]');

/** Opens the phone's picker, and takes `file` in it. */
async function choose(page: Page, file: SentFile, open = () => addButton(page).click()) {
  const picker = page.waitForEvent("filechooser");
  await open();
  await (await picker).setFiles(file);
}

async function add(page: Page, file: SentFile): Promise<void> {
  await choose(page, file);
  await inDialog(page, "Add file").click();
  await expect(status(page)).toHaveText(`Added ${file.name}`);
  await expect(dialog(page)).toHaveCount(0);
}

async function openBooking(page: Page, tripId: string, bookingId: string): Promise<void> {
  await page.goto(`/trips/${tripId}/bookings/${bookingId}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
}

/** A trip with one flight, which has these files, opened on the flight. */
async function flightWith(page: Page, device: OtherDevice, ...files: SentFile[]) {
  const id = await device.create(exampleTrip());
  const flight = newBooking(FLIGHT);
  await device.change(id, flight);
  const fileIds: string[] = [];
  for (const file of files) fileIds.push(await device.addFile(id, flight.id, file));
  await openBooking(page, id, flight.id);
  return { id, bookingId: flight.id, fileIds };
}

const isUpload = (request: Request) =>
  isTripWrite(request) && new URL(request.url()).pathname.endsWith("/files");

function trackUploads(page: Page): Request[] {
  const uploads: Request[] = [];
  page.on("request", (request) => {
    if (isUpload(request)) uploads.push(request);
  });
  return uploads;
}

/** Both file routes, and nothing else. */
const fileRoutes = (url: URL) => /^\/v1\/trips\/.*\/files(\/|$)/.test(url.pathname);
const noRoute = (route: Route) =>
  route.fulfill({
    status: 404,
    contentType: "application/problem+json",
    body: JSON.stringify({
      type: "about:blank",
      title: "Not found",
      status: 404,
      code: "not_found",
    }),
  });

/**
 * Lets the next upload reach the API as it is, and holds the API's answer. `page.route` can't: it
 * hands an upload on without its file.
 */
async function holdNextAnswer(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const held = new Promise<{ requestId: string; responseStatusCode?: number }>((resolve) =>
    cdp.once("Fetch.requestPaused", resolve),
  );
  const patterns = [{ urlPattern: "*/files", requestStage: "Response" as const }];
  await cdp.send("Fetch.enable", { patterns });
  const finish = async (act: (requestId: string) => Promise<unknown>) => {
    await act((await held).requestId);
    await cdp.detach();
  };
  return {
    status: held.then((answer) => answer.responseStatusCode),
    pass: () => finish((requestId) => cdp.send("Fetch.continueRequest", { requestId })),
    lose: () =>
      finish((requestId) =>
        cdp.send("Fetch.failRequest", { requestId, errorReason: "ConnectionReset" }),
      ),
  };
}

const comeBack = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));

/** Stands in for the phone's share sheet, or takes it away. Call it before the page opens. */
async function shareSheet(page: Page, kind: "stub" | "none" | "closed" | "broken"): Promise<void> {
  await page.addInitScript((sheet) => {
    const shared: { name: string; type: string; bytes: number[] }[] = [];
    const share = async ({ files = [] }: ShareData) => {
      if (sheet === "closed") throw new DOMException("closed", "AbortError");
      if (sheet === "broken") throw new DOMException("no", "NotAllowedError");
      for (const file of files) {
        const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
        shared.push({ name: file.name, type: file.type, bytes });
      }
    };
    const value = (of: unknown) => ({
      configurable: true,
      value: sheet === "none" ? undefined : of,
    });
    Object.defineProperty(
      navigator,
      "canShare",
      value(() => true),
    );
    Object.defineProperty(navigator, "share", value(share));
    Object.assign(window, { shared });
  }, kind);
}
const sharedFiles = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { shared: { name: string; type: string; bytes: number[] }[] }).shared,
  );

/**
 * The phone is slow to hand over the bytes of slow.pdf. They are released as the page sends its next
 * change, before anything on the page can answer it, or by `release()`. Call it before the page opens.
 */
async function slowUntilSent(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const read = Blob.prototype.arrayBuffer;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    Object.assign(window, { release });
    Blob.prototype.arrayBuffer = function (this: Blob) {
      // Read now, so that once released only the page's own steps are left.
      const bytes = read.call(this);
      return this instanceof File && this.name === "slow.pdf" ? held.then(() => bytes) : bytes;
    };
    const send = window.fetch;
    window.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/changes")) release();
      return send.call(this, input, init);
    };
  });
}

test.describe("add and list", () => {
  test("the largest PDF, then a PNG named as a PDF, one request each, oldest first", async ({
    page,
    device,
  }) => {
    const { id, bookingId } = await flightWith(page, device);
    const uploads = trackUploads(page);
    await expect(section(page)).toContainText(SHARED);
    await expect(section(page)).toContainText("No files yet");
    const files = [pdf("e-ticket.pdf", MAX_FILE_BYTES), png("photo.pdf")];
    const pngBytes = files[1]?.buffer.byteLength ?? 0;
    expect(pngBytes).toBeGreaterThan(1024);
    expect(pngBytes).toBeLessThan(1000 * 1024);
    const pngSize = `${Math.round(pngBytes / 1024)} KB`;
    for (const file of files) await add(page, file);
    const listed = async () => {
      await expect(rows(page)).toHaveCount(2);
      await expect(rows(page).nth(0)).toContainText("e-ticket.pdf");
      await expect(rows(page).nth(0)).toContainText("10 MB");
      await expect(rows(page).nth(1)).toContainText("photo.pdf");
      await expect(rows(page).nth(1).locator("p").nth(1)).toHaveText(pngSize);
      await expect(section(page)).not.toContainText("No files yet");
    };
    await listed();
    expect(uploads).toHaveLength(2);
    expect(new Set(uploads.map((upload) => upload.headers()["idempotency-key"])).size).toBe(2);

    await page.reload();
    await listed();
    await expect(section(page)).toContainText(SHARED);
    const stored = (await device.bookings(id)).find((booking) => booking.id === bookingId)?.files;
    expect(stored?.map((file) => [file.name, file.contentType, file.sizeBytes])).toEqual([
      ["e-ticket.pdf", "application/pdf", MAX_FILE_BYTES],
      ["photo.pdf", "image/png", files[1]?.buffer.byteLength],
    ]);
    for (const [index, file] of files.entries()) {
      const { bytes } = await device.file(id, stored?.[index]?.id ?? "");
      expect(bytes.equals(file.buffer), file.name).toBe(true);
    }
  });

  test("leaving the question about a chosen file sends nothing", async ({ page, device }) => {
    await flightWith(page, device);
    const uploads = trackUploads(page);
    const file = pdf("e-ticket.pdf");
    for (const leave of [
      () => inDialog(page, "Cancel").click(),
      () => page.keyboard.press("Escape"),
    ]) {
      // The same file can be chosen again: the picker starts empty each time.
      const picker = page.waitForEvent("filechooser");
      await addButton(page).click();
      const chooser = await picker;
      expect(await chooser.element().evaluate((input) => (input as HTMLInputElement).value)).toBe(
        "",
      );
      await chooser.setFiles(file);
      await expect(dialog(page)).toContainText("e-ticket.pdf");
      await expect(dialog(page)).toContainText("4 KB");
      await leave();
      await expect(dialog(page)).toHaveCount(0);
      await expect(addButton(page)).toBeFocused();
    }
    expect(uploads).toEqual([]);
  });
});

test.describe("bad files are stopped", () => {
  test("a wrong type, an empty file and one byte too many each say so", async ({
    page,
    device,
  }) => {
    await flightWith(page, device);
    const uploads = trackUploads(page);
    const html = { ...pdf("ticket.pdf"), buffer: Buffer.from("<!doctype html><p>%PDF-</p>") };
    for (const [file, says] of [
      [html, "ticket.pdf isn't a PDF, a JPEG or a PNG."],
      [{ ...pdf("empty.pdf"), buffer: Buffer.alloc(0) }, "empty.pdf is empty."],
      [pdf("large.pdf", MAX_FILE_BYTES + 1), "large.pdf is larger than 10 MB."],
    ] as const) {
      await choose(page, file);
      await expect(section(page).getByRole("alert")).toContainText(says);
      await expect(dialog(page)).toHaveCount(0);
      await expect(addButton(page)).toHaveAccessibleDescription(new RegExp(says));
    }
    expect(uploads).toEqual([]);

    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(500)]);
    await add(page, { name: "IMG_0001", mimeType: "application/octet-stream", buffer: jpeg });
    await expect(section(page).getByRole("alert")).toHaveText("");
    await expect(rows(page)).toContainText(["IMG_0001"]);
    expect(uploads).toHaveLength(1);
  });

  test("an 11th file is stopped, also when the tenth came from another device", async ({
    page,
    device,
  }) => {
    const nine = Array.from({ length: MAX_BOOKING_FILES - 1 }, (_, i) => pdf(`file ${i + 1}.pdf`));
    const { id, bookingId } = await flightWith(page, device, ...nine);
    const uploads = trackUploads(page);
    await choose(page, pdf("mine.pdf"));
    await revealed(dialog(page));
    await device.addFile(id, bookingId, pdf("theirs.pdf"));
    // The page doesn't know yet, so the API refuses it.
    await inDialog(page, "Add file").click();
    const full = "This booking has 10 files, the most it can have. Remove one first.";
    await expect(dialog(page).getByRole("alert")).toHaveText(full);
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
    expect(uploads).toHaveLength(1);
    await inDialog(page, "Close").click();
    await expect(rows(page)).toHaveCount(10);

    const picker = page.waitForEvent("filechooser", { timeout: 1000 }).then(
      () => "opened",
      () => "not opened",
    );
    await addButton(page).click();
    await expect(section(page).getByRole("alert")).toHaveText(full);
    await expect(dialog(page)).toHaveCount(0);
    expect(await picker).toBe("not opened");
    expect(uploads).toHaveLength(1);
    expect((await device.bookings(id))[0]?.files).toHaveLength(10);

    await remover(page, "theirs.pdf").click();
    await inDialog(page, "Remove").click();
    await expect(rows(page)).toHaveCount(9);
    await expect(section(page).getByRole("alert")).toHaveText("");
    await add(page, pdf("mine.pdf"));
    await expect(rows(page)).toHaveCount(10);
  });

  test("a tenth file that arrives while the question is open stops the add", async ({
    page,
    device,
  }) => {
    const nine = Array.from({ length: MAX_BOOKING_FILES - 1 }, (_, i) => pdf(`file ${i + 1}.pdf`));
    const { id, bookingId } = await flightWith(page, device, ...nine);
    const uploads = trackUploads(page);
    await choose(page, pdf("mine.pdf"));
    await revealed(dialog(page));
    await device.addFile(id, bookingId, pdf("theirs.pdf"));
    await comeBack(page);
    await expect(rows(page)).toHaveCount(10);
    const full = "This booking has 10 files, the most it can have. Remove one first.";
    await expect(dialog(page).getByRole("alert")).toHaveText(full);
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
    await inDialog(page, "Close").click();
    await expect(dialog(page)).toHaveCount(0);
    expect(uploads).toEqual([]);
  });

  test("a booking cancelled while the question is open stops the add", async ({ page, device }) => {
    const { id, bookingId } = await flightWith(page, device);
    const uploads = trackUploads(page);
    await choose(page, pdf("mine.pdf"));
    await revealed(dialog(page));
    await device.change(id, { type: "booking.update", bookingId, status: "cancelled" });
    await comeBack(page);
    await expect(addButton(page)).toHaveCount(0);
    await expect(dialog(page).getByRole("alert")).toHaveText(
      "This booking was cancelled, so files can't be added to it.",
    );
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
    await inDialog(page, "Close").click();
    await expect(dialog(page)).toHaveCount(0);
    expect(uploads).toEqual([]);
  });

  test("a cancelled booking stops the add, also after a refusal the plan could not follow", async ({
    page,
    device,
  }) => {
    const { id, bookingId } = await flightWith(page, device);
    await page.route(
      (url) => fileRoutes(url),
      (route) =>
        route.fulfill({
          status: 409,
          contentType: "application/problem+json",
          body: JSON.stringify({
            type: "about:blank",
            title: "Conflict",
            status: 409,
            code: "conflict",
          }),
        }),
    );
    await page.route(
      (url) => url.pathname === `/v1/trips/${id}`,
      (route) => route.abort(),
    );
    await choose(page, pdf("mine.pdf"));
    await inDialog(page, "Add file").click();
    await expect(inDialog(page, "Refresh")).toBeVisible();
    await device.change(id, { type: "booking.update", bookingId, status: "cancelled" });
    await comeBack(page);
    await expect(addButton(page)).toHaveCount(0);
    await expect(dialog(page).getByRole("alert")).toHaveText(
      "This booking was cancelled, so files can't be added to it.",
    );
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
  });

  test("an upload whose answer was lost keeps its Try again when the booking is cancelled", async ({
    page,
    device,
  }) => {
    const { id, bookingId } = await flightWith(page, device);
    const uploads = trackUploads(page);
    await choose(page, pdf("mine.pdf"));
    await revealed(dialog(page));
    const answer = await holdNextAnswer(page);
    await inDialog(page, "Add file").click();
    expect(await answer.status).toBe(201);
    await answer.lose();
    await expect(dialog(page).getByRole("alert")).toContainText(UNKNOWN);
    await device.change(id, { type: "booking.update", bookingId, status: "cancelled" });
    await comeBack(page);
    await expect(addButton(page)).toHaveCount(0);
    await expect(dialog(page).getByRole("button")).toHaveText(["Close", "Try again"]);
    await inDialog(page, "Try again").click();
    await expect(status(page)).toHaveText("Added mine.pdf");
    expect(uploads).toHaveLength(2);
    expect(uploads[1]?.headers()["idempotency-key"]).toBe(uploads[0]?.headers()["idempotency-key"]);
  });

  test("a full list stops the add, also after a refusal the plan could not follow", async ({
    page,
    device,
  }) => {
    const nine = Array.from({ length: MAX_BOOKING_FILES - 1 }, (_, i) => pdf(`file ${i + 1}.pdf`));
    const { id, bookingId } = await flightWith(page, device, ...nine);
    await page.route(
      (url) => url.pathname === `/v1/trips/${id}`,
      (route) => route.abort(),
    );
    await choose(page, pdf("mine.pdf"));
    await revealed(dialog(page));
    await device.addFile(id, bookingId, pdf("theirs.pdf"));
    await inDialog(page, "Add file").click();
    await expect(rows(page)).toHaveCount(10);
    await expect(dialog(page).getByRole("alert")).toHaveText(
      "This booking has 10 files, the most it can have. Remove one first.",
    );
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
  });
});

test.describe("one upload once", () => {
  test("the tenth file's answer is lost, and Try again sends the same request", async ({
    page,
    device,
  }) => {
    const nine = Array.from({ length: MAX_BOOKING_FILES - 1 }, (_, i) => pdf(`file ${i + 1}.pdf`));
    const { id } = await flightWith(page, device, ...nine);
    const uploads = trackUploads(page);
    const tenth = pdf("tenth.pdf", 300_000);
    await choose(page, tenth);
    const answer = await holdNextAnswer(page);
    await inDialog(page, "Add file").click();
    expect(await answer.status).toBe(201);
    await page.keyboard.press("Escape");
    await answer.lose();
    await expect(dialog(page).getByRole("alert")).toContainText(UNKNOWN);
    await expect(dialog(page)).toContainText("tenth.pdf");
    await expect(dialog(page).locator("button:enabled")).toHaveText(["Close", "Try again"]);

    await comeBack(page);
    await expect(rows(page)).toHaveCount(10);
    await expect(dialog(page).getByRole("alert")).toContainText(UNKNOWN);
    const again = page.waitForResponse((res) => isUpload(res.request()));
    await inDialog(page, "Try again").click();
    const replay = await again;
    // The API replays only for the same key, id, name and bytes; anything else is a 422.
    expect(replay.status()).toBe(201);
    expect(await replay.headerValue("idempotent-replayed")).toBe("true");
    await expect(status(page)).toHaveText("Added tenth.pdf");
    await expect(dialog(page)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(10);
    expect(uploads).toHaveLength(2);
    expect(uploads[1]?.headers()["idempotency-key"]).toBe(uploads[0]?.headers()["idempotency-key"]);

    const files = (await device.bookings(id))[0]?.files ?? [];
    expect(files.map((file) => file.name)).toEqual([...nine, tenth].map((file) => file.name));
    expect((await device.file(id, files[9]?.id ?? "")).bytes.equals(tenth.buffer)).toBe(true);
  });

  test("a late check of an earlier choice never replaces the file being added", async ({
    page,
    device,
  }) => {
    // The phone is slow to hand over the bytes of slow.pdf, until the test lets it.
    await page.addInitScript(() => {
      const read = Blob.prototype.arrayBuffer;
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      Object.assign(window, { release });
      Blob.prototype.arrayBuffer = async function (this: Blob) {
        if (this instanceof File && this.name === "slow.pdf") await held;
        return read.call(this);
      };
    });
    const { id } = await flightWith(page, device);
    const uploads = trackUploads(page);
    await choose(page, pdf("slow.pdf"));
    await choose(page, pdf("chosen.pdf"));
    await revealed(dialog(page));
    const answer = await holdNextAnswer(page);
    await inDialog(page, "Add file").click();
    expect(await answer.status).toBe(201);
    await answer.lose();
    await expect(dialog(page).getByRole("alert")).toContainText(UNKNOWN);
    await page.evaluate(() => (window as unknown as { release: () => void }).release());
    await page.waitForTimeout(300);
    await expect(dialog(page)).toContainText("chosen.pdf");
    await expect(dialog(page)).not.toContainText("slow.pdf");
    await inDialog(page, "Try again").click();
    await expect(status(page)).toHaveText("Added chosen.pdf");
    await expect(dialog(page)).toHaveCount(0);
    // The late check opens nothing afterwards either.
    await page.waitForTimeout(300);
    await expect(dialog(page)).toHaveCount(0);
    expect(uploads).toHaveLength(2);
    expect(uploads[1]?.headers()["idempotency-key"]).toBe(uploads[0]?.headers()["idempotency-key"]);
    const files = (await device.bookings(id))[0]?.files ?? [];
    expect(files.map((file) => file.name)).toEqual(["chosen.pdf"]);
  });

  test("a late check is dropped when the role changed meanwhile", async ({ page, device }) => {
    // The phone is slow to hand over the bytes of slow.pdf, until the test lets it.
    await page.addInitScript(() => {
      const read = Blob.prototype.arrayBuffer;
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      Object.assign(window, { release });
      Blob.prototype.arrayBuffer = async function (this: Blob) {
        if (this instanceof File && this.name === "slow.pdf") await held;
        return read.call(this);
      };
    });
    const { id } = await flightWith(page, device);
    await choose(page, pdf("slow.pdf"));
    await rewriteTrip(page, id, (plan) => {
      plan.trip.role = "viewer";
    });
    await comeBack(page);
    await expect(status(page)).toHaveText("Your role on this trip no longer allows changes");
    await page.unrouteAll({ behavior: "wait" });
    await comeBack(page);
    await expect(addButton(page)).toBeVisible();
    await page.evaluate(() => (window as unknown as { release: () => void }).release());
    await page.waitForTimeout(300);
    await expect(dialog(page)).toHaveCount(0);
  });

  test("a late check is dropped when the booking was cancelled meanwhile", async ({
    page,
    device,
  }) => {
    // The phone is slow to hand over the bytes of slow.pdf, until the test lets it.
    await page.addInitScript(() => {
      const read = Blob.prototype.arrayBuffer;
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      Object.assign(window, { release });
      Blob.prototype.arrayBuffer = async function (this: Blob) {
        if (this instanceof File && this.name === "slow.pdf") await held;
        return read.call(this);
      };
    });
    const { id, bookingId } = await flightWith(page, device);
    await choose(page, pdf("slow.pdf"));
    await device.change(id, { type: "booking.update", bookingId, status: "cancelled" });
    await comeBack(page);
    await expect(addButton(page)).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { release: () => void }).release());
    await page.waitForTimeout(300);
    await expect(dialog(page)).toHaveCount(0);
  });

  test("a late check is dropped when another change to the booking became unresolved", async ({
    page,
    device,
  }) => {
    // The phone is slow to hand over the bytes of slow.pdf, until the test lets it.
    await page.addInitScript(() => {
      const read = Blob.prototype.arrayBuffer;
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      Object.assign(window, { release });
      Blob.prototype.arrayBuffer = async function (this: Blob) {
        if (this instanceof File && this.name === "slow.pdf") await held;
        return read.call(this);
      };
    });
    await flightWith(page, device);
    const uploads = trackUploads(page);
    const asking = page.getByRole("dialog", { name: "Add this file?" });
    await choose(page, pdf("slow.pdf"));
    await page.route("**/changes", (route) => route.abort());
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByText(UNKNOWN)).toBeVisible();
    await page.evaluate(() => (window as unknown as { release: () => void }).release());
    await page.waitForTimeout(300);
    await expect(asking).toHaveCount(0);
    // Dropped for good: it doesn't open once the change is settled either.
    await page.getByRole("button", { name: "Close" }).click();
    await expect(addButton(page)).toBeEnabled();
    await page.waitForTimeout(300);
    await expect(asking).toHaveCount(0);
    expect(uploads).toEqual([]);
  });

  test("a late check that ends as Confirm is sent is dropped", async ({ page, device }) => {
    await slowUntilSent(page);
    await flightWith(page, device);
    const uploads = trackUploads(page);
    const asking = page.getByRole("dialog", { name: "Add this file?" });
    await choose(page, pdf("slow.pdf"));
    await page.route("**/changes", (route) => route.abort());
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByText(UNKNOWN)).toBeVisible();
    await page.waitForTimeout(300);
    await expect(asking).toHaveCount(0);
    await page.getByRole("button", { name: "Close" }).click();
    await expect(addButton(page)).toBeEnabled();
    await page.waitForTimeout(300);
    await expect(asking).toHaveCount(0);
    expect(uploads).toEqual([]);
  });

  test("a late check that ends while a question about the booking is open is dropped", async ({
    page,
    device,
  }) => {
    await slowUntilSent(page);
    await flightWith(page, device);
    await choose(page, pdf("slow.pdf"));
    await page.getByRole("button", { name: "Cancel booking" }).click();
    await revealed(dialog(page));
    await page.evaluate(() => (window as unknown as { release: () => void }).release());
    await page.waitForTimeout(300);
    await expect(dialog(page)).toHaveCount(1);
    await expect(page.getByRole("dialog", { name: "Add this file?" })).toHaveCount(0);
  });

  test("an answer counts until 120 seconds, and not after", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const flight = newBooking(FLIGHT);
    await device.change(id, flight);
    await page.clock.install();
    await openBooking(page, id, flight.id);
    const send = async (name: string) => {
      await choose(page, pdf(name));
      await revealed(dialog(page));
      const answer = await holdNextAnswer(page);
      // From here the page's time stands still unless the test moves it.
      await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
      await inDialog(page, "Add file").click();
      expect(await answer.status).toBe(201);
      await page.clock.runFor(119_999);
      await expect(inDialog(page, "Saving")).toBeVisible();
      return answer;
    };
    const inTime = await send("in time.pdf");
    const reread = page.waitForResponse((res) => res.url().endsWith(`/trips/${id}/bookings`));
    await inTime.pass();
    await reread;
    await page.clock.resume();
    await expect(status(page)).toHaveText("Added in time.pdf");
    await expect(rows(page)).toHaveCount(1);

    const late = await send("late.pdf");
    await page.clock.runFor(1);
    await expect(dialog(page).getByRole("alert")).toContainText(UNKNOWN);
    await page.clock.resume();
    await late.pass().catch(() => {});
    await expect(dialog(page).getByRole("alert")).toContainText(UNKNOWN);
    await inDialog(page, "Close").click();
    await expect(status(page)).toHaveText("This is the latest plan");
    await expect(rows(page)).toHaveCount(2);
  });
});

test.describe("open", () => {
  test("an image shows in a dialog, whatever its name says", async ({ page, device }) => {
    const { id, bookingId } = await flightWith(page, device, png("photo.pdf", 400, 600));
    await device.change(id, { type: "booking.update", bookingId, status: "cancelled" });
    await openBooking(page, id, bookingId);
    await opener(page, "photo.pdf").click();
    const image = dialog(page).getByRole("img", { name: "photo.pdf" });
    await expect(image).toBeVisible();
    expect(
      await image.evaluate((shown: HTMLImageElement) => [shown.naturalWidth, shown.naturalHeight]),
    ).toEqual([400, 600]);
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
    const url = (await image.getAttribute("src")) ?? "";
    expect(url).toMatch(/^blob:/);
    await inDialog(page, "Close").click();
    await expect(dialog(page)).toHaveCount(0);
    // The phone's memory is free again.
    expect(await page.evaluate((from) => fetch(from).then(String, () => "gone"), url)).toBe("gone");
  });

  for (const kind of ["none", "broken"] as const) {
    test(`a PDF downloads where the share sheet is ${kind}`, async ({ page, device }) => {
      const ticket = pdf("e-ticket.pdf", 200_000);
      await shareSheet(page, kind);
      await flightWith(page, device, ticket);
      await opener(page, ticket.name).click();
      const download = page.waitForEvent("download");
      await inDialog(page, "Share or save").click();
      const saved = await download;
      expect(saved.suggestedFilename()).toBe(ticket.name);
      expect((await readFile(await saved.path())).equals(ticket.buffer)).toBe(true);
    });
  }

  test("a PDF goes to the share sheet, and isn't downloaded too", async ({ page, device }) => {
    const ticket = pdf("e-ticket.pdf");
    await shareSheet(page, "stub");
    await flightWith(page, device, ticket);
    const downloads: string[] = [];
    page.on("download", (download) => downloads.push(download.suggestedFilename()));
    await opener(page, ticket.name).click();
    await inDialog(page, "Share or save").click();
    await expect.poll(async () => (await sharedFiles(page)).length).toBe(1);
    const [shared] = await sharedFiles(page);
    expect(shared).toMatchObject({ name: ticket.name, type: "application/pdf" });
    expect(Buffer.from(shared?.bytes ?? []).equals(ticket.buffer)).toBe(true);
    await expect(inDialog(page, "Share or save")).toBeEnabled();
    expect(downloads).toEqual([]);
  });

  test("a share sheet that is closed again downloads nothing", async ({ page, device }) => {
    const ticket = pdf("e-ticket.pdf");
    await shareSheet(page, "closed");
    await flightWith(page, device, ticket);
    const downloads: string[] = [];
    page.on("download", (download) => downloads.push(download.suggestedFilename()));
    await opener(page, ticket.name).click();
    await inDialog(page, "Share or save").click();
    await expect(inDialog(page, "Share or save")).toBeEnabled();
    await page.waitForTimeout(300);
    expect(downloads).toEqual([]);
  });

  test("a failed or cut off fetch says so, and a second try works", async ({ page, device }) => {
    await flightWith(page, device, png("photo.png"));
    for (const fail of [
      (route: Route) => route.abort(),
      (route: Route) => route.fulfill({ status: 500, body: "{}" }),
      (route: Route) => route.fulfill({ status: 200, contentType: "image/png", body: "half" }),
    ]) {
      await page.route(fileRoutes, fail);
      await opener(page, "photo.png").click();
      await expect(dialog(page).getByRole("alert")).toContainText("This file could not be opened.");
      await page.unrouteAll({ behavior: "wait" });
      await inDialog(page, "Try again").click();
      await expect(dialog(page).getByRole("img")).toBeVisible();
      await expect(dialog(page).getByRole("alert")).toHaveCount(0);
      await inDialog(page, "Close").click();
    }
  });

  test("a file removed on another device is no longer shown or shared", async ({
    page,
    device,
  }) => {
    await shareSheet(page, "none");
    const { id, fileIds } = await flightWith(page, device, pdf("e-ticket.pdf"), png("photo.png"));
    const [ticket = "", photo = ""] = fileIds;
    await opener(page, "e-ticket.pdf").click();
    await expect(inDialog(page, "Share or save")).toBeVisible();
    await device.change(id, { type: "file.remove", fileId: ticket });
    await comeBack(page);
    await expect(dialog(page).getByRole("alert")).toHaveText("This file was removed.");
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
    await inDialog(page, "Close").click();

    await opener(page, "photo.png").click();
    const image = dialog(page).getByRole("img");
    await expect(image).toBeVisible();
    const url = (await image.getAttribute("src")) ?? "";
    await device.change(id, { type: "file.remove", fileId: photo });
    await comeBack(page);
    await expect(dialog(page).getByRole("alert")).toHaveText("This file was removed.");
    await expect(dialog(page).getByRole("img")).toHaveCount(0);
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
    expect(await page.evaluate((from) => fetch(from).then(String, () => "gone"), url)).toBe("gone");
  });

  test("an image the phone can't show can still be saved", async ({ page, device }) => {
    const broken = { ...png("broken.png"), buffer: png("").buffer.subarray(0, 8) };
    await shareSheet(page, "none");
    await flightWith(page, device, broken);
    await opener(page, "broken.png").click();
    await expect(dialog(page)).toContainText("This image can't be shown here.");
    const download = page.waitForEvent("download");
    await inDialog(page, "Share or save").click();
    expect((await readFile(await (await download).path())).equals(broken.buffer)).toBe(true);
  });
});

test.describe("remove", () => {
  test("asks once, sends one change, and the file is gone", async ({ page, device }) => {
    const { id, fileIds } = await flightWith(page, device, pdf("wrong.pdf"), pdf("right.pdf"));
    const writes = trackWrites(page);
    for (const leave of [
      () => inDialog(page, "Keep it").click(),
      () => page.keyboard.press("Escape"),
    ]) {
      await remover(page, "wrong.pdf").click();
      await expect(dialog(page)).toContainText("Remove wrong.pdf?");
      await leave();
      await expect(dialog(page)).toHaveCount(0);
      await expect(remover(page, "wrong.pdf")).toBeFocused();
    }
    expect(writes).toEqual([]);

    await remover(page, "wrong.pdf").click();
    await inDialog(page, "Remove").click();
    await expect(status(page)).toHaveText("Removed wrong.pdf");
    expect(writes.map(changeIn)).toEqual([{ type: "file.remove", fileId: fileIds[0] }]);
    await page.reload();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText(["right.pdf"]);
    expect((await device.file(id, fileIds[0] ?? "")).status).toBe(404);
    expect((await device.file(id, fileIds[1] ?? "")).status).toBe(200);
  });

  test("a file that another device removed says so, opened or removed", async ({
    page,
    device,
  }) => {
    const { id, fileIds } = await flightWith(page, device, pdf("one.pdf"), pdf("two.pdf"));
    const [one = "", two = ""] = fileIds;
    await device.change(id, { type: "file.remove", fileId: one });
    await opener(page, "one.pdf").click();
    await expect(dialog(page).getByRole("alert")).toHaveText("This file was removed.");
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
    await inDialog(page, "Close").click();
    await expect(addButton(page)).toBeFocused();
    await expect(rows(page)).toHaveCount(1);

    await remover(page, "two.pdf").click();
    await device.change(id, { type: "file.remove", fileId: two });
    await inDialog(page, "Remove").click();
    await expect(dialog(page).getByRole("alert")).toHaveText(
      "two.pdf was already removed, so there is nothing left to change.",
    );
    await inDialog(page, "Close").click();
    await expect(section(page)).toContainText("No files yet");
    await expect(addButton(page)).toBeFocused();
  });

  test("a removal question for a file removed meanwhile offers only Close", async ({
    page,
    device,
  }) => {
    const { id, fileIds } = await flightWith(page, device, pdf("one.pdf"), pdf("two.pdf"));
    const writes = trackWrites(page);
    await remover(page, "one.pdf").click();
    await revealed(dialog(page));
    await device.change(id, { type: "file.remove", fileId: fileIds[0] ?? "" });
    await comeBack(page);
    await expect(dialog(page).getByRole("alert")).toHaveText(
      "one.pdf was already removed, so there is nothing left to change.",
    );
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
    await inDialog(page, "Close").click();
    expect(writes).toEqual([]);
  });

  test("a refused removal of a file that is gone offers only Close, also when the plan can't be read", async ({
    page,
    device,
  }) => {
    const { id, fileIds } = await flightWith(page, device, pdf("one.pdf"), pdf("two.pdf"));
    await remover(page, "one.pdf").click();
    await revealed(dialog(page));
    await device.change(id, { type: "file.remove", fileId: fileIds[0] ?? "" });
    await page.route(
      (url) => url.pathname === `/v1/trips/${id}`,
      (route) => route.abort(),
    );
    await inDialog(page, "Remove").click();
    await expect(rows(page)).toHaveCount(1);
    await expect(dialog(page).getByRole("alert")).toHaveText(
      "one.pdf was already removed, so there is nothing left to change.",
    );
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
  });

  test("a removal whose answer was lost can be tried again after a read shows it gone", async ({
    page,
    device,
  }) => {
    const { id } = await flightWith(page, device, pdf("one.pdf"), pdf("two.pdf"));
    const writes = trackWrites(page);
    let lose = true;
    await page.route("**/changes", async (route) => {
      if (!lose) return route.continue();
      lose = false;
      await route.fetch();
      await route.abort();
    });
    await remover(page, "one.pdf").click();
    await inDialog(page, "Remove").click();
    await expect(dialog(page).getByRole("alert")).toContainText(UNKNOWN);
    await comeBack(page);
    await expect(rows(page)).toHaveCount(1);
    await expect(dialog(page).locator("button:enabled")).toHaveText(["Close", "Try again"]);
    const again = page.waitForResponse((res) => res.url().endsWith(`/trips/${id}/changes`));
    await inDialog(page, "Try again").click();
    expect(await (await again).headerValue("idempotent-replayed")).toBe("true");
    await expect(status(page)).toHaveText("Removed one.pdf");
    expect(writes).toHaveLength(2);
    expect(writes[1]?.key).toBe(writes[0]?.key);
  });

  test("after a removal, focus goes to the nearest file that is still there", async ({
    page,
    device,
  }) => {
    const { id, fileIds } = await flightWith(
      page,
      device,
      pdf("a.pdf"),
      pdf("b.pdf"),
      pdf("c.pdf"),
    );
    await remover(page, "b.pdf").click();
    await revealed(dialog(page));
    await device.change(id, { type: "file.remove", fileId: fileIds[2] ?? "" });
    await inDialog(page, "Remove").click();
    await expect(status(page)).toHaveText("Removed b.pdf");
    await expect(rows(page)).toHaveCount(1);
    await expect(opener(page, "a.pdf")).toBeFocused();
  });

  test("after a removal, focus goes to a file another device added meanwhile", async ({
    page,
    device,
  }) => {
    const { id, bookingId } = await flightWith(page, device, pdf("a.pdf"), pdf("b.pdf"));
    await remover(page, "b.pdf").click();
    await revealed(dialog(page));
    await device.addFile(id, bookingId, pdf("c.pdf"));
    await inDialog(page, "Remove").click();
    await expect(status(page)).toHaveText("Removed b.pdf");
    await expect(rows(page)).toHaveCount(2);
    await expect(opener(page, "c.pdf")).toBeFocused();
  });

  test("after a removal, focus follows the files read again, also when the plan could not be", async ({
    page,
    device,
  }) => {
    const { id } = await flightWith(page, device, pdf("a.pdf"), pdf("b.pdf"), pdf("c.pdf"));
    await page.route(
      (url) => url.pathname === `/v1/trips/${id}`,
      (route) => route.abort(),
    );
    await remover(page, "b.pdf").click();
    await inDialog(page, "Remove").click();
    await expect(page.getByText("Saved. The latest plan could not be loaded.")).toBeVisible();
    await expect(rows(page)).toHaveCount(2);
    await expect(opener(page, "c.pdf")).toBeFocused();
  });

  test("a booking's removal says that its files go too, only when it has some", async ({
    page,
    device,
  }) => {
    const { id, bookingId, fileIds } = await flightWith(page, device);
    const remove = page.getByRole("button", { name: "Remove", exact: true });
    const cancel = page.getByRole("button", { name: "Cancel booking", exact: true });
    const asks = async (button: Locator) => {
      await button.click();
      const text = await dialog(page).textContent();
      await inDialog(page, "Keep it").click();
      await expect(dialog(page)).toHaveCount(0);
      return text;
    };
    expect(await asks(remove)).not.toMatch(/file/i);
    // A file added while the question is open is in it after the next read.
    await remove.click();
    await expect(dialog(page)).not.toContainText(/file/i);
    fileIds.push(await device.addFile(id, bookingId, pdf("one.pdf")));
    await comeBack(page);
    await expect(dialog(page)).toContainText("Its file goes with it.");
    await inDialog(page, "Keep it").click();
    await expect(rows(page)).toHaveCount(1);
    expect(await asks(remove)).toContain("Its file goes with it.");
    fileIds.push(await device.addFile(id, bookingId, pdf("two.pdf")));
    await comeBack(page);
    await expect(rows(page)).toHaveCount(2);
    expect(await asks(remove)).toContain("Its files go with it.");
    expect(await asks(cancel)).not.toMatch(/file/i);

    await remove.click();
    await inDialog(page, "Remove").click();
    await expect(page.getByRole("status")).toHaveText(`Removed ${FLIGHT}`);
    for (const fileId of fileIds) expect((await device.file(id, fileId)).status).toBe(404);
  });

  test("a cancelled booking keeps its files: they open and can be removed, not added to", async ({
    page,
    device,
  }) => {
    const { id, bookingId } = await flightWith(page, device, png("photo.png"));
    await page.getByRole("button", { name: "Cancel booking" }).click();
    await inDialog(page, "Cancel booking").click();
    await expect(status(page)).toHaveText(`Cancelled ${FLIGHT}`);
    await opener(page, "photo.png").click();
    await expect(dialog(page).getByRole("img")).toBeVisible();
    await inDialog(page, "Close").click();
    await expect(addButton(page)).toHaveCount(0);
    await remover(page, "photo.png").click();
    await inDialog(page, "Remove").click();
    await expect(status(page)).toHaveText("Removed photo.png");
    await expect(page.locator("#booking-files")).toBeFocused();
    expect((await device.bookings(id)).find(({ id }) => id === bookingId)?.files).toEqual([]);
  });

  test("saved, but the files can't be read again: changes wait for a read that works", async ({
    page,
    device,
  }) => {
    const { id } = await flightWith(page, device, pdf("one.pdf"), pdf("two.pdf"));
    await page.route(
      (url) => url.pathname === `/v1/trips/${id}/bookings`,
      (route) => route.abort(),
    );
    await remover(page, "one.pdf").click();
    await inDialog(page, "Remove").click();
    await expect(page.getByText("Saved. The latest plan could not be loaded.")).toBeVisible();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator("#booking-files")).toBeFocused();
    await expect(addButton(page)).toBeDisabled();
    await expect(remover(page, "two.pdf")).toBeDisabled();
    await expect(opener(page, "two.pdf")).toBeEnabled();
    await page.unrouteAll({ behavior: "wait" });
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(rows(page)).toHaveCount(1);
    await expect(addButton(page)).toBeEnabled();
  });
});

test.describe("no file storage", () => {
  test("adding and opening say so, and the rest of the booking works", async ({ page, device }) => {
    const { id } = await flightWith(page, device, pdf("e-ticket.pdf"));
    await page.route(fileRoutes, noRoute);
    const rereads: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === `/v1/trips/${id}/bookings`) rereads.push("read");
    });
    await choose(page, pdf("another.pdf"));
    await inDialog(page, "Add file").click();
    await expect(dialog(page).getByRole("alert")).toHaveText("Files can't be added right now.");
    await expect(dialog(page).getByRole("button")).toHaveText(["Close"]);
    expect(rereads).toHaveLength(1);
    await inDialog(page, "Close").click();
    await expect(dialog(page)).toHaveCount(0);

    await opener(page, "e-ticket.pdf").click();
    await expect(dialog(page).getByRole("alert")).toHaveText(
      "This file can't be opened right now.",
    );
    expect(rereads).toHaveLength(3);
    await inDialog(page, "Close").click();

    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByLabel("Confirmation code").fill("TEST42");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("TEST42", { exact: true })).toBeVisible();
  });

  for (const act of ["add", "open"] as const) {
    test(`to ${act} a file of a booking that was removed says Booking not found`, async ({
      page,
      device,
    }) => {
      const { id, bookingId } = await flightWith(page, device, pdf("e-ticket.pdf"));
      if (act === "add") await choose(page, pdf("another.pdf"));
      await device.change(id, { type: "booking.remove", bookingId });
      if (act === "add") await inDialog(page, "Add file").click();
      else await opener(page, "e-ticket.pdf").click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Booking not found");
      await expect(dialog(page)).toHaveCount(0);
      await expect(page.getByText("right now")).toHaveCount(0);
    });
  }
});

test.describe("roles and privacy", () => {
  test("a co-admin can add and remove; any other role can only open", async ({ page, device }) => {
    const { id } = await flightWith(page, device, png("photo.png"));
    const as = async (role: string) => {
      await page.unrouteAll({ behavior: "wait" });
      await rewriteTrip(page, id, (plan) => {
        plan.trip.role = role;
      });
      await page.reload();
    };
    await as("co_admin");
    await add(page, pdf("e-ticket.pdf"));
    await remover(page, "e-ticket.pdf").click();
    await inDialog(page, "Remove").click();
    await expect(status(page)).toHaveText("Removed e-ticket.pdf");

    for (const role of ["traveler", "viewer", "guest"]) {
      await as(role);
      await opener(page, "photo.png").click();
      await expect(dialog(page).getByRole("img"), role).toBeVisible();
      await inDialog(page, "Close").click();
      await expect(section(page).locator("button"), role).toHaveText(["Open"]);
      await expect(page.locator("input"), role).toHaveCount(0);
    }
  });

  test("losing the editing role closes the question, but not an open file", async ({
    page,
    device,
  }) => {
    const { id } = await flightWith(page, device, png("photo.png"));
    const lose = async () => {
      await rewriteTrip(page, id, (plan) => {
        plan.trip.role = "viewer";
      });
      await comeBack(page);
      await expect(status(page)).toHaveText("Your role on this trip no longer allows changes");
    };
    for (const ask of [
      () => choose(page, pdf("e-ticket.pdf")),
      () => remover(page, "photo.png").click(),
    ]) {
      await ask();
      await expect(dialog(page)).toBeVisible();
      await lose();
      await expect(dialog(page)).toHaveCount(0);
      await page.unrouteAll({ behavior: "wait" });
      await comeBack(page);
      await expect(addButton(page)).toBeVisible();
      await expect(dialog(page)).toHaveCount(0);
      await page.reload();
    }
    await opener(page, "photo.png").click();
    await lose();
    await expect(dialog(page).getByRole("img")).toBeVisible();
  });

  test("no address, history entry or console line holds a file's name", async ({
    page,
    device,
  }) => {
    const names = ["Zoë seat 32A & 32B.pdf", "Zoë passport page.png"] as const;
    const seen: string[] = [];
    page.on("request", (request) => seen.push(request.url()));
    page.on("framenavigated", (frame) => seen.push(frame.url()));
    page.on("console", (line) => seen.push(line.text()));
    page.on("pageerror", (error) => seen.push(String(error)));
    await shareSheet(page, "none");
    await flightWith(page, device);
    await add(page, pdf(names[0]));
    await add(page, png(names[1]));
    await opener(page, names[0]).click();
    const download = page.waitForEvent("download");
    await inDialog(page, "Share or save").click();
    await (await download).path();
    await inDialog(page, "Close").click();
    await opener(page, names[1]).click();
    await expect(dialog(page).getByRole("img")).toBeVisible();
    await inDialog(page, "Close").click();
    for (const name of names) {
      await remover(page, name).click();
      await inDialog(page, "Remove").click();
      await expect(status(page)).toHaveText(`Removed ${name}`);
    }
    seen.push(
      ...(await page.evaluate(() => [
        JSON.stringify(history.state),
        document.title,
        ...(
          window as unknown as { navigation: { entries(): { url: string; getState(): unknown }[] } }
        ).navigation
          .entries()
          .flatMap((entry) => [entry.url, JSON.stringify(entry.getState()) ?? ""]),
      ])),
    );
    expect(seen.filter((line) => line.includes("/files")).length).toBeGreaterThan(3);
    for (const line of seen) {
      for (const part of ["Zoë", "Zo%C3%AB", "Zo%EB", "seat", "passport"]) {
        expect(line.toLowerCase()).not.toContain(part.toLowerCase());
      }
    }
  });
});

test.describe("usable by touch and keyboard, and labelled", () => {
  test("the section and its dialogs are named, big enough and readable", async ({
    page,
    device,
  }) => {
    test.setTimeout(60_000);
    const check = async (screen: string) => {
      await expectTouchable(page, screen);
      await expectContrast(page, screen);
    };
    await flightWith(page, device, pdf("e-ticket.pdf"), png("photo.png"));
    await expect(opener(page, "e-ticket.pdf")).toHaveCount(1);
    await expect(remover(page, "photo.png")).toHaveCount(1);
    await check("files");
    await choose(page, { ...pdf("notes.txt"), buffer: Buffer.from("notes") });
    await expect(section(page).getByRole("alert")).toContainText("notes.txt");
    await check("files, with a mistake");
    await choose(page, pdf(`${"a-very-long-name-".repeat(8)}.pdf`));
    await revealed(dialog(page));
    await check("adding a file");
    await inDialog(page, "Cancel").click();
    for (const name of ["e-ticket.pdf", "photo.png"]) {
      await opener(page, name).click();
      await revealed(dialog(page));
      const shown = dialog(page)
        .getByRole(name === "photo.png" ? "img" : "button")
        .first();
      await expect(shown).toBeVisible();
      await check(`open ${name}`);
      await inDialog(page, "Close").click();
    }
    await remover(page, "photo.png").click();
    await revealed(dialog(page));
    await check("removal question");
  });

  test("a file can be added, opened and removed by keyboard alone", async ({ page, device }) => {
    await flightWith(page, device);
    const press = async (control: Locator) => {
      await tabTo(page, control);
      await page.keyboard.press("Enter");
    };
    await choose(page, png("photo.png"), () => press(addButton(page)));
    await revealed(dialog(page));
    await press(inDialog(page, "Add file"));
    await expect(status(page)).toHaveText("Added photo.png");
    await expect(addButton(page)).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(opener(page, "photo.png")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog(page).getByRole("img")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(opener(page, "photo.png")).toBeFocused();
    await press(remover(page, "photo.png"));
    await revealed(dialog(page));
    await press(inDialog(page, "Remove"));
    await expect(status(page)).toHaveText("Removed photo.png");
    await expect(addButton(page)).toBeFocused();
  });

  test("by touch, focus goes back to Open, and after a removal to the nearest file", async ({
    page,
    device,
  }) => {
    const files = ["one.png", "two.png", "three.png"].map((name) => png(name, 40, 40));
    await flightWith(page, device, ...files);
    // On an iPhone a tap doesn't focus the button it lands on.
    await page.evaluate(() => {
      document.addEventListener("mousedown", (event) => event.preventDefault(), true);
    });
    await opener(page, "two.png").tap();
    await revealed(dialog(page));
    await inDialog(page, "Close").tap();
    await expect(dialog(page)).toHaveCount(0);
    await expect(opener(page, "two.png")).toBeFocused();
    const remove = async (name: string) => {
      await remover(page, name).tap();
      await revealed(dialog(page));
      await inDialog(page, "Remove").tap();
      await expect(status(page)).toHaveText(`Removed ${name}`);
    };
    await remove("two.png");
    await expect(opener(page, "three.png")).toBeFocused();
    await remove("three.png");
    await expect(opener(page, "one.png")).toBeFocused();
    await remove("one.png");
    await expect(addButton(page)).toBeFocused();
  });

  test("each dialog is named, starts on its title and keeps Tab inside", async ({
    page,
    device,
  }) => {
    await flightWith(page, device, pdf("e-ticket.pdf"), png("photo.png"));
    const inside = async (name: string) => {
      await revealed(dialog(page));
      await expect(dialog(page)).toHaveAccessibleName(name);
      await expect(dialog(page).getByRole("heading", { name, exact: true })).toBeFocused();
      for (let presses = 0; presses < 6; presses++) {
        await page.keyboard.press("Tab");
        expect(
          await dialog(page).evaluate((shown) => shown.contains(document.activeElement)),
          `${name}, Tab ${presses + 1}`,
        ).toBe(true);
      }
      await page.keyboard.press("Escape");
      await expect(dialog(page)).toHaveCount(0);
    };
    await choose(page, pdf("notes.pdf"));
    await inside("Add this file?");
    await opener(page, "e-ticket.pdf").click();
    await expect(inDialog(page, "Share or save")).toBeVisible();
    await inside("e-ticket.pdf");
    await opener(page, "photo.png").click();
    await expect(dialog(page).getByRole("img")).toBeVisible();
    await inside("photo.png");
    await remover(page, "photo.png").click();
    await inside("Remove photo.png?");
  });

  test("while another change to the booking is unresolved, files are locked", async ({
    page,
    device,
  }) => {
    await flightWith(page, device, pdf("e-ticket.pdf"));
    await page.route("**/changes", (route) => route.abort());
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByText(UNKNOWN)).toBeVisible();
    await expect(addButton(page)).toBeDisabled();
    await expect(remover(page, "e-ticket.pdf")).toBeDisabled();
    await expect(opener(page, "e-ticket.pdf")).toBeDisabled();
    await expect(page.getByRole("main").locator("button:enabled")).toHaveText([
      "Close",
      "Try again",
    ]);
    await page.getByRole("button", { name: "Close" }).click();
    await expect(addButton(page)).toBeEnabled();
    await expect(opener(page, "e-ticket.pdf")).toBeEnabled();
  });
});
