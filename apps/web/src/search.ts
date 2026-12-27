/**
 * Search params stay the raw URL-decoded strings. The router's default parser JSON-decodes values,
 * so `origin=%22MNL%22` would reach validation as `MNL`; here it stays `"MNL"` and is rejected.
 * A repeated key becomes an array, which validation rejects too.
 */
export function parseRawSearch(search: string): Record<string, string | string[]> {
  // No prototype, so `constructor`, `toString` and `__proto__` are ordinary keys.
  const out: Record<string, string | string[]> = Object.create(null);
  for (const [key, value] of new URLSearchParams(search)) {
    const seen = out[key];
    if (seen === undefined) out[key] = value;
    else out[key] = Array.isArray(seen) ? [...seen, value] : [seen, value];
  }
  return out;
}

export function stringifyRawSearch(search: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (value === undefined || value === null) continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}
