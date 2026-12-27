/**
 * Money display from integer minor units. Amounts never pass through floating-point arithmetic:
 * the integer is split into whole and minor parts with BigInt, rounding is integer arithmetic, and
 * `Intl.NumberFormat` receives either a BigInt or an exact decimal string.
 */

const LOCALE = "en-US";

/** The currency's minor digits, from `Intl.NumberFormat`: PHP has 2, JPY has 0. */
export function minorDigits(currency: string): number {
  const digits = new Intl.NumberFormat(LOCALE, { style: "currency", currency }).resolvedOptions()
    .maximumFractionDigits;
  if (digits === undefined) throw new Error(`no minor digits for ${currency}`);
  return digits;
}

function formatter(currency: string, fractionDigits: { min: number; max: number }) {
  return new Intl.NumberFormat(LOCALE, {
    style: "currency",
    currency,
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: fractionDigits.min,
    maximumFractionDigits: fractionDigits.max,
  });
}

/** An exact decimal string (`12345.67`), which `Intl.NumberFormat` formats without rounding. */
function decimal(text: string): Intl.StringNumericLiteral {
  if (!/^-?\d+(\.\d+)?$/.test(text)) throw new Error(`not a decimal: ${text}`);
  return text as Intl.StringNumericLiteral;
}

interface Split {
  sign: "" | "-";
  /** The absolute amount in minor units. */
  minor: bigint;
  /** Minor units per whole unit (100 for PHP, 1 for JPY). */
  scale: bigint;
  digits: number;
}

function split(amountMinor: number, currency: string): Split {
  if (!Number.isSafeInteger(amountMinor)) throw new Error(`not a safe integer: ${amountMinor}`);
  const digits = minorDigits(currency);
  const value = BigInt(amountMinor);
  return {
    sign: value < 0n ? "-" : "",
    minor: value < 0n ? -value : value,
    scale: 10n ** BigInt(digits),
    digits,
  };
}

/** Integer division rounding half up (away from zero on the absolute amount). */
function roundHalfUp(value: bigint, unit: bigint): bigint {
  return (value * 2n + unit) / (unit * 2n);
}

/**
 * The full format: whole units with no decimals when the minor part is zero, otherwise the
 * currency's digits. `9180000` PHP is `₱91,800`; `1234567` PHP is `₱12,345.67`; `45900` JPY is
 * `¥45,900`.
 */
export function formatFull(amountMinor: number, currency: string): string {
  const { sign, minor, scale, digits } = split(amountMinor, currency);
  const whole = minor / scale;
  const fraction = minor % scale;
  if (fraction === 0n) {
    return formatter(currency, { min: 0, max: 0 }).format(decimal(`${sign}${whole}`));
  }
  const text = `${sign}${whole}.${fraction.toString().padStart(digits, "0")}`;
  return formatter(currency, { min: digits, max: digits }).format(decimal(text));
}

/** Formats a number of thousands and puts `K` right after the digits: `₱41.5K`. */
function withK(currency: string, thousands: string, fractionDigits: number): string {
  const parts = formatter(currency, { min: 0, max: fractionDigits }).formatToParts(
    decimal(thousands),
  );
  const numeric = new Set(["integer", "group", "decimal", "fraction"]);
  let last = -1;
  parts.forEach((part, index) => {
    if (numeric.has(part.type)) last = index;
  });
  return parts.map((part, index) => (index === last ? `${part.value}K` : part.value)).join("");
}

/**
 * The compact format for calendar cells, rounding half up. Under 1,000 whole units it is the full
 * format (`98000` PHP is `₱980`). From 1,000 up to but not including 100,000 it is thousands with
 * one decimal, dropping `.0` (`4150000` is `₱41.5K`, `2400000` is `₱24K`, `4596000` is `₱46K`).
 * From 100,000 up it is whole thousands (`16400000` is `₱164K`).
 */
export function formatCompact(amountMinor: number, currency: string): string {
  const { sign, minor, scale } = split(amountMinor, currency);
  if (minor < 1000n * scale) return formatFull(amountMinor, currency);
  if (minor < 100_000n * scale) {
    const tenths = roundHalfUp(minor, 100n * scale);
    const whole = tenths / 10n;
    const tenth = tenths % 10n;
    return withK(currency, tenth === 0n ? `${sign}${whole}` : `${sign}${whole}.${tenth}`, 1);
  }
  return withK(currency, `${sign}${roundHalfUp(minor, 1000n * scale)}`, 0);
}
