import { createHash } from "node:crypto";
import { BookingFileForm, type BookingFileType, MAX_FILE_BYTES } from "@whenture/contracts";
import { ProblemError } from "../../problem.ts";
import { invalidRequest } from "../trips/routes.ts";

/** A file that passed every check that needs no database. */
export type Upload = {
  /** In lower case. */
  id: string;
  name: string;
  type: BookingFileType;
  bytes: Uint8Array;
  sha256: string;
};

/** What a body may hold besides the file: the id, the part headers and the file's name. */
const MAX_BODY_BYTES = MAX_FILE_BYTES + 64 * 1024;

const refused = (detail: string) => new ProblemError("invalid_request", { detail });

/**
 * The whole body, or undefined once it is over the limit: the rest is then left unread. It counts
 * what arrives, because `Content-Length` is only what the sender says.
 */
async function readBody(
  body: ReadableStream<Uint8Array> | null,
): Promise<Buffer<ArrayBuffer> | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body?.getReader();
  for (;;) {
    const read = await reader?.read();
    if (read === undefined || read.done) return Buffer.concat(chunks);
    size += read.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      reader?.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(read.value);
  }
}

async function readForm(request: Request): Promise<FormData> {
  let body: Buffer<ArrayBuffer> | undefined;
  try {
    body = await readBody(request.body);
    if (body !== undefined) {
      const headers = { "Content-Type": request.headers.get("Content-Type") ?? "" };
      return await new Response(body, { headers }).formData();
    }
  } catch {
    throw refused("The body must be a multipart form");
  }
  throw refused("The file is too large");
}

const SIGNATURES: readonly [BookingFileType, string, readonly number[]][] = [
  ["application/pdf", "file.pdf", [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ["image/jpeg", "file.jpg", [0xff, 0xd8, 0xff]],
  ["image/png", "file.png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
];

const MAX_NAME_LENGTH = 200;

/**
 * The name to show: the part after the last slash of either kind, without control characters and
 * without the characters that turn text around, which can make `gpj.exe` look like `exe.jpg`.
 */
function cleanName(sent: string, fallback: string): string {
  const last = sent.slice(Math.max(sent.lastIndexOf("/"), sent.lastIndexOf("\\")) + 1);
  const clean = last.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim();
  return [...clean].slice(0, MAX_NAME_LENGTH).join("") || fallback;
}

/**
 * Reads an upload's multipart form. Anything but exactly one `id` and one `file` of an accepted
 * type and size, and no other part, is 400. The file's first bytes decide its type, never the type or name it was sent
 * with.
 */
export async function readUpload(request: Request): Promise<Upload> {
  const form = await readForm(request);
  const [ids, files] = [form.getAll("id"), form.getAll("file")];
  if ([...form].length !== 2 || ids.length !== 1 || files.length !== 1) {
    throw refused("Send exactly one id and one file");
  }
  const parsed = BookingFileForm.safeParse({ id: ids[0], file: files[0] });
  if (!parsed.success) throw invalidRequest(parsed.error.issues);
  const { id, file } = parsed.data;
  if (file.size === 0) throw refused("The file is empty");
  if (file.size > MAX_FILE_BYTES) throw refused("The file is too large");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const found = SIGNATURES.find(([, , start]) => start.every((byte, i) => bytes[i] === byte));
  if (found === undefined) throw refused("The file must be a PDF, a JPEG or a PNG");
  const [type, fallback] = found;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { id: id.toLowerCase(), name: cleanName(file.name, fallback), type, bytes, sha256 };
}
