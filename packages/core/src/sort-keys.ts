/*
 * Fractional index strings for ordering stops and cities without renumbering. A key is a string of
 * the digits 0-9 and a-z, read as a base-36 fraction after the point. Generated keys never end in
 * 0, so there is always room before any key. Order is plain string order (`a < b`), computed in
 * TypeScript, never by a database collation.
 */

const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";
const KEY = /^[0-9a-z]+$/;

function digit(c: string): number {
  return DIGITS.indexOf(c);
}

/** A key with its trailing zeros removed: the same fraction. */
function trimmed(key: string): string {
  return key.replace(/0+$/, "");
}

/** A key strictly between the fractions `a` (may be "") and `b` (null: 1). Neither ends in 0. */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? "0") === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a === "" ? 0 : digit(a[0] as string);
  const digitB = b === null ? DIGITS.length : digit(b[0] as string);
  if (digitB - digitA > 1) return DIGITS[Math.round((digitA + digitB) / 2)] as string;
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return (DIGITS[digitA] as string) + midpoint(a.slice(1), null);
}

/**
 * A new key that sorts strictly after `before` and strictly before `after`. Null `before` means
 * "first", null `after` means "last". Throws when a key has other characters, when `before` does
 * not sort before `after`, or when no key fits between them (keys equal as fractions, or a key of
 * only zeros as `after`).
 */
export function sortKeyBetween(before: string | null, after: string | null): string {
  for (const key of [before, after]) {
    if (key !== null && !KEY.test(key)) throw new Error(`invalid sort key: ${key}`);
  }
  if (before !== null && after !== null && !(before < after)) {
    throw new Error(`sort key ${before} does not sort before ${after}`);
  }
  const a = before === null ? "" : trimmed(before);
  const b = after === null ? null : trimmed(after);
  if (b === "" || (b !== null && a === b)) {
    throw new Error(`no sort key fits between ${before ?? "start"} and ${after ?? "end"}`);
  }
  const key = midpoint(a, b);
  if ((before !== null && !(before < key)) || (after !== null && !(key < after))) {
    throw new Error(`no sort key fits between ${before ?? "start"} and ${after ?? "end"}`);
  }
  return key;
}

/** Compares two sort keys in key order, for `Array.prototype.sort`. */
export function compareSortKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
