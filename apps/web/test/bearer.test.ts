import { join } from "node:path";
import { describe, expect, inject, test, vi } from "vitest";
import { createApiClient, MissingBearerError } from "../src/api/client.ts";
import { createTokenStore } from "../src/auth/token-store.ts";
import { listFiles, read } from "./helpers/files.ts";
import { SENTINEL_TOKEN } from "./helpers/global-setup.ts";
import { webRoot } from "./helpers/paths.ts";

const MONTH = "/v1/destinations/{destinationId}/month" as const;
const params = {
  path: { destinationId: "0199c5a2-7b1e-7c3a-9d4f-2a6b8c0d1e3f" },
  query: { month: "2027-02", cabin: "economy", origin: "MNL" },
} as const;

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": status === 200 ? "application/json" : "application/problem+json" },
  });
}

/** Section 5.7's three storage calls and the lines that hold them to one key and two values. */
const THEME_RULE = {
  get: "localStorage.getItem(THEME_KEY)",
  set: "localStorage.setItem(THEME_KEY, choice)",
  remove: "localStorage.removeItem(THEME_KEY)",
  key: 'const THEME_KEY = "whenture.theme";',
  type: 'type ThemeChoice = "light" | "dark";',
  parameter: "(choice: ThemeChoice)",
  guard: 'if (choice !== "light" && choice !== "dark") return;',
} as const;

/** The storage test's pattern, for the theme's own tests. */
const FORBIDDEN_IN_SOURCE =
  /localStorage|sessionStorage|indexedDB|document\.cookie|import\.meta\.env|VITE_|process\.env/;

/** index.html's one inline script, as section 5.7 gives it. */
const THEME_SCRIPT =
  '<script>try{var t=localStorage.getItem("whenture.theme");if(t==="light"||t==="dark")document.documentElement.classList.add(t);else if(t!==null)localStorage.removeItem("whenture.theme")}catch(e){}</script>';

/**
 * What breaks the theme's storage rule in `source`, or nothing: each of section 5.7's lines exactly
 * once, the guard on the line directly before the write, no assignment to `choice`, and nothing the
 * storage test forbids once those lines are taken out.
 */
function themeRuleProblems(source: string, forbidden: RegExp): string[] {
  const problems: string[] = [];
  for (const [name, text] of Object.entries(THEME_RULE)) {
    const count = source.split(text).length - 1;
    if (count !== 1) problems.push(`${name} appears ${count} times`);
  }
  const lines = source.split("\n").map((line) => line.trim());
  const write = lines.findIndex((line) => line.includes(THEME_RULE.set));
  if (write < 1 || lines[write - 1] !== THEME_RULE.guard) {
    problems.push("the guard is not the line directly before the write");
  }
  if (
    /\bchoice\s*(?:[-+*/%&|^]|\?\?|&&|\|\|)?=(?![=>])|\bchoice\s*(?:\+\+|--)|(?:\+\+|--)\s*choice\b/.test(
      source,
    )
  ) {
    problems.push("choice is assigned");
  }
  const rest = Object.values(THEME_RULE).reduce((text, line) => text.replaceAll(line, ""), source);
  if (forbidden.test(rest)) problems.push(`left over: ${forbidden.exec(rest)?.[0]}`);
  return problems;
}

describe("dev bearer stays in memory and is sent on every request", () => {
  test("every API call sends Authorization: Bearer with the current token", async () => {
    const store = createTokenStore();
    const fetchMock = vi.fn(async (_request: Request) => jsonResponse(200, { days: [] }));
    const client = createApiClient({
      baseUrl: "http://localhost",
      getToken: store.get,
      onUnauthorized: store.clear,
      fetch: fetchMock,
    });
    store.set("first-token");
    await client.GET(MONTH, { params });
    store.set("second-token");
    await client.GET(MONTH, { params });
    const sent = fetchMock.mock.calls.map(([request]) => request.headers.get("Authorization"));
    expect(sent).toEqual(["Bearer first-token", "Bearer second-token"]);
  });

  test("every request bypasses the browser HTTP cache", async () => {
    const caches: string[] = [];
    const client = createApiClient({
      baseUrl: "http://localhost",
      getToken: () => "t",
      onUnauthorized: () => {},
      fetch: async (request) => {
        caches.push(request.cache);
        return jsonResponse(200, { days: [] });
      },
    });
    await client.GET(MONTH, { params });
    await client.GET(MONTH, { params });
    expect(caches).toEqual(["no-store", "no-store"]);
  });

  test("with no token the client makes no request", async () => {
    const fetchMock = vi.fn(async (_request: Request) => jsonResponse(200, {}));
    const client = createApiClient({
      baseUrl: "http://localhost",
      getToken: () => null,
      onUnauthorized: () => {},
      fetch: fetchMock,
    });
    await expect(client.GET(MONTH, { params })).rejects.toBeInstanceOf(MissingBearerError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a 401 clears the token", async () => {
    const store = createTokenStore();
    store.set("rejected");
    const client = createApiClient({
      baseUrl: "http://localhost",
      getToken: store.get,
      onUnauthorized: store.clear,
      fetch: async () => jsonResponse(401, { code: "unauthenticated" }),
    });
    await client.GET(MONTH, { params });
    expect(store.get()).toBeNull();
  });

  test("the token store counts every credential change", () => {
    const store = createTokenStore();
    expect(store.generation()).toBe(0);
    store.set("a");
    store.clear();
    store.clear();
    store.set("a");
    expect(store.generation()).toBe(3);
  });

  test("the token store notifies subscribers and holds the token nowhere but its closure", () => {
    const store = createTokenStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.set("t");
    store.clear();
    store.clear();
    unsubscribe();
    store.set("u");
    expect(listener).toHaveBeenCalledTimes(2);
  });

  test("app source never touches a browser storage, a cookie or an environment variable", () => {
    const forbidden =
      /localStorage|sessionStorage|indexedDB|document\.cookie|import\.meta\.env|VITE_|process\.env/;
    // The one exception: what was typed and not saved yet, in the session storage only.
    const draftFile = join(webRoot, "src/routes/trips/drafts.ts");
    // The theme's one key is held to its own rule.
    const themeFile = join(webRoot, "src/shell/theme.ts");
    const offenders = listFiles(join(webRoot, "src")).filter((file) => {
      const source = read(file);
      if (file === themeFile) return themeRuleProblems(source, forbidden).length > 0;
      return forbidden.test(file === draftFile ? source.replaceAll("sessionStorage", "") : source);
    });
    expect(offenders).toEqual([]);
    expect(read(draftFile).match(/sessionStorage/g)).toHaveLength(1);
  });

  test("the production build contains no token value and no VITE_ variable carrying one", () => {
    const files = listFiles(inject("buildDir"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = read(file);
      expect(text.includes(SENTINEL_TOKEN), file).toBe(false);
      expect(/VITE_[A-Z_]*(TOKEN|BEARER)/.test(text), file).toBe(false);
    }
  });
});

describe("the theme's storage", () => {
  const themeFile = join(webRoot, "src/shell/theme.ts");

  test("the theme is the only thing kept in local storage, under one key with two values", () => {
    const users = listFiles(join(webRoot, "src")).filter((file) =>
      read(file).includes("localStorage"),
    );
    expect(users).toEqual([themeFile]);
    expect(themeRuleProblems(read(themeFile), FORBIDDEN_IN_SOURCE)).toEqual([]);
    // Control: the drafts use the other storage, and are not counted here.
    expect(read(join(webRoot, "src/routes/trips/drafts.ts"))).toContain("sessionStorage");
  });

  test("the storage rule rejects another call, another key, another value, a reassignment and a second write", () => {
    const source = read(themeFile);
    const broken = {
      "another call": source.replace(
        `${THEME_RULE.remove};`,
        `${THEME_RULE.remove};\n    localStorage.clear();`,
      ),
      "another key": source.replace('"whenture.theme"', '"whenture.other"'),
      "another value": source.replace(THEME_RULE.set, "localStorage.setItem(THEME_KEY, token)"),
      "a reassignment": source.replace(
        `try {\n    ${THEME_RULE.guard}`,
        `try {\n    choice = token;\n    ${THEME_RULE.guard}`,
      ),
      "a second write": `${source}\nfunction other() {\n  globalThis.localStorage.setItem(THEME_KEY, "light");\n}\n`,
    };
    const expected = {
      "another call": ["left over: localStorage"],
      "another key": ["key appears 0 times"],
      "another value": [
        "set appears 0 times",
        "the guard is not the line directly before the write",
        "left over: localStorage",
      ],
      "a reassignment": ["choice is assigned"],
      "a second write": ["left over: localStorage"],
    };
    for (const [name, text] of Object.entries(broken)) {
      expect(text, name).not.toBe(source);
      expect(themeRuleProblems(text, FORBIDDEN_IN_SOURCE), name).toEqual(
        expected[name as keyof typeof expected],
      );
    }
    expect(themeRuleProblems(source, FORBIDDEN_IN_SOURCE)).toEqual([]);
  });

  test("index.html's one inline script reads only the theme key and runs before every stylesheet and module script", () => {
    const pages = {
      source: read(join(webRoot, "index.html")),
      built: read(join(inject("buildDir"), "index.html")),
    };
    for (const [name, html] of Object.entries(pages)) {
      const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/g)].map(
        ([tag]) => tag,
      );
      expect(inline, name).toEqual([THEME_SCRIPT]);
      const at = html.indexOf(THEME_SCRIPT);
      const later = [
        ...html.matchAll(
          /<link\b[^>]*\brel="stylesheet"[^>]*>|<script\b[^>]*\btype="module"[^>]*>/g,
        ),
      ];
      expect(later.length, name).toBeGreaterThan(0);
      for (const tag of later) expect(tag.index, `${name}: ${tag[0]}`).toBeGreaterThan(at);
      const rest = html.replace(THEME_SCRIPT, "");
      expect(FORBIDDEN_IN_SOURCE.test(rest), name).toBe(false);
      expect(/<script(?![^>]*\bsrc=)[^>]*>/.test(rest), name).toBe(false);
      expect(/\son[a-z]+\s*=/i.test(rest), name).toBe(false);
    }
  });
});
