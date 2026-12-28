/**
 * The query parameters that move a connection: postgres.js 4 reads `host`, `port`, `user`,
 * `password` and `dbname` before the URL's own parts, and sends `database` to the server as the
 * database to open. `hostaddr` does the same in libpq tools.
 */
const TARGET_PARAMETERS = new Set([
  "host",
  "hostaddr",
  "port",
  "user",
  "password",
  "dbname",
  "database",
]);

/**
 * Why `url` may open another database than its host, port, user and path say, or null when it
 * can't. Anything that checks a database URL, or hands its parts to another program, refuses such
 * a URL first. The answer never holds a value from the URL.
 */
export function databaseUrlOverride(url: string): string | null {
  // `new URL` ends the host at a raw "#"; postgres.js reads on to the last "@" after it.
  if (url.includes("#")) return 'must not contain a raw "#" (write it as %23)';
  const query = url.indexOf("?");
  if (query === -1) return null;
  const names = [...new URL(`postgres://x${url.slice(query)}`).searchParams.keys()];
  const found = new Set(names.map((n) => n.toLowerCase()).filter((n) => TARGET_PARAMETERS.has(n)));
  if (found.size === 0) return null;
  return `must not set ${[...found].join(", ")} after the "?": put it in the URL itself`;
}
