import { CurrencyCode, MAX_AMOUNT_MINOR } from "@whenture/contracts";

/*
 * Prices as typed and as stored. A price is an integer in the currency's minor units; text goes in
 * and out digit by digit, so no float is ever involved.
 */

/**
 * Digits after the point in ISO 4217, for the currencies that don't have 2. `Intl` is not asked: it
 * gives the digits people write, such as 0 for IDR, and those differ between browsers.
 */
const DIGITS: Readonly<Record<number, readonly string[]>> = {
  0: "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF".split(" "),
  3: "BHD IQD JOD KWD LYD OMR TND".split(" "),
  4: "CLF UYW".split(" "),
};

/** Digits after the point: 2 for PHP, 0 for JPY. */
export function currencyDigits(currency: string): number {
  const found = Object.entries(DIGITS).find(([, currencies]) => currencies.includes(currency));
  return found === undefined ? 2 : Number(found[0]);
}

/** `Philippine Peso` for `PHP`, or null for a code this phone doesn't know. */
export function currencyName(currency: string): string | null {
  if (!CurrencyCode.safeParse(currency).success) return null;
  const name = new Intl.DisplayNames("en", { type: "currency" }).of(currency);
  return name === undefined || name === currency ? null : name;
}

export type ParsedPrice = { amountMinor: number | null } | { problem: string };

/** Digits, one decimal point, and commas only between groups of three. Empty means no price. */
export function parsePrice(text: string, currency: string): ParsedPrice {
  const typed = text.trim();
  if (typed === "") return { amountMinor: null };
  const match = /^(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/.exec(typed);
  if (match === null) return { problem: "Enter an amount, such as 1,234" };
  const [, whole = "", decimals = ""] = match;
  const digits = currencyDigits(currency);
  if (decimals.length > digits) {
    return {
      problem:
        digits === 0
          ? `${currency} amounts have no decimals`
          : `${currency} amounts have up to ${digits} decimals`,
    };
  }
  const minor = BigInt(whole.replaceAll(",", "") + decimals.padEnd(digits, "0"));
  return minor > BigInt(MAX_AMOUNT_MINOR)
    ? { problem: "That amount is too large" }
    : { amountMinor: Number(minor) };
}

/** `1,234.50` for 123450 PHP. `parsePrice` reads it back as the same amount. */
export function priceText(amountMinor: number, currency: string): string {
  const digits = currencyDigits(currency);
  const text = String(amountMinor).padStart(digits + 1, "0");
  const whole = text.slice(0, text.length - digits).replace(/\B(?=(\d{3})+$)/g, ",");
  return digits === 0 ? whole : `${whole}.${text.slice(-digits)}`;
}
