import { MAX_BOOKING_FILES, MAX_FILE_BYTES } from "@whenture/contracts";

/*
 * What the app checks about a file before it is sent. The API decides by the same rules, so a file
 * that passes here is only refused when the booking has changed.
 */

/** How a PDF, a JPEG and a PNG start. The type and name a phone gives a file can be wrong. */
const STARTS: readonly (readonly number[])[] = [
  [0x25, 0x50, 0x44, 0x46, 0x2d],
  [0xff, 0xd8, 0xff],
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
];

/** What the phone's picker offers. An iPhone turns its own photo format into a JPEG for this. */
export const PICKER_TYPES = "application/pdf,image/jpeg,image/png";

export const FILES_FULL = `This booking has ${MAX_BOOKING_FILES} files, the most it can have. Remove one first.`;

const KB = 1024;
const MB = KB * KB;

/** A file's size in words, as a phone shows it: `812 bytes`, `48 KB`, `1.5 MB`. */
export function sizeText(bytes: number): string {
  if (bytes < KB) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  const kb = Math.round(bytes / KB);
  return kb < KB ? `${kb} KB` : `${Number((bytes / MB).toFixed(1))} MB`;
}

/**
 * The chosen file, read into memory, or what is wrong with it. The copy stays the same for "Try
 * again", also when the phone has taken its own file away by then.
 */
export async function checkFile(chosen: File): Promise<{ file: File } | { problem: string }> {
  const { name, size, type } = chosen;
  if (size === 0) return { problem: `${name} is empty.` };
  if (size > MAX_FILE_BYTES) {
    return { problem: `${name} is larger than ${sizeText(MAX_FILE_BYTES)}.` };
  }
  let buffer: ArrayBuffer;
  try {
    buffer = await chosen.arrayBuffer();
  } catch {
    return { problem: `${name} could not be read. Try again.` };
  }
  const bytes = new Uint8Array(buffer);
  return STARTS.some((start) => start.every((byte, i) => bytes[i] === byte))
    ? { file: new File([buffer], name, { type }) }
    : { problem: `${name} isn't a PDF, a JPEG or a PNG.` };
}
