import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { apiEnvSchema } from "../src/env.ts";
import { API_ENV_NAMES, repoRoot } from "./helpers.ts";

/*
 * AC5 and AC9: docs/deploy/cloud-build.md gives the image and migration commands, names every
 * variable and the database login of each process, lists the OpenID Connect settings E1b must
 * supply, explains how to pick the cloud profile at build time and at runtime, and names no
 * provider.
 */

const guide = readFileSync(join(repoRoot, "docs/deploy/cloud-build.md"), "utf8");

/** The text under `heading` (a line starting with #), up to the next heading of the same or higher level. */
function section(heading: string): string {
  const lines = guide.split("\n");
  const start = lines.findIndex((line) => line.trim() === heading);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const level = heading.indexOf(" ");
  const end = lines.findIndex(
    (line, i) => i > start && /^#+ /.test(line) && line.indexOf(" ") <= level,
  );
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

/** Providers the guide must not name. Distinctive names match in any case, common words only as proper nouns. */
const PROVIDERS_ANY_CASE = [
  "aws",
  "amazon",
  "google",
  "gcp",
  "azure",
  "microsoft",
  "entra",
  "cloudflare",
  "vercel",
  "netlify",
  "fly\\.io",
  "heroku",
  "digitalocean",
  "hetzner",
  "linode",
  "akamai",
  "scaleway",
  "ovh",
  "supabase",
  "planetscale",
  "upstash",
  "cockroach",
  "firebase",
  "auth0",
  "okta",
  "cognito",
  "keycloak",
  "authentik",
  "authelia",
  "zitadel",
  "kinde",
  "workos",
  "stytch",
  "logto",
  "fusionauth",
  "github",
  "gitlab",
];
const PROVIDERS_PROPER = ["Render", "Railway", "Neon", "Oracle", "Apple", "Clerk", "Ory", "Koyeb"];

function namedProviders(text: string): string[] {
  return [
    ...PROVIDERS_ANY_CASE.filter((name) => new RegExp(`\\b${name}\\b`, "i").test(text)),
    ...PROVIDERS_PROPER.filter((name) => new RegExp(`\\b${name}\\b`).test(text)),
  ];
}

describe("cloud deployment settings are documented", () => {
  it("gives the image build command and the migration command", () => {
    expect(section("## The image")).toContain("docker build -f apps/api/Dockerfile");
    const setup = section("## Database setup is a deploy step");
    expect(setup).toContain("node dist/migrate.js");
    expect(setup).toContain("OWNER_DATABASE_URL");
  });

  it("the shell examples pass settings through variables, never as placeholders the shell misreads", () => {
    const blocks = [...guide.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    // An unquoted < or > is a redirection, so no example may hold a <placeholder>.
    for (const block of blocks) expect(block).not.toMatch(/[<>]/);
    const build = section("## The image");
    // The image takes no settings: one build runs anywhere, and no sign-in setting is baked in.
    expect(build).not.toContain("--build-arg");
    expect(section("## Database setup is a deploy step")).toContain(
      "docker run --rm -e OWNER_DATABASE_URL whenture-cloud node dist/migrate.js",
    );
  });

  it("names every environment variable of each process", () => {
    const api = section("### API process (`node dist/main.js`)");
    for (const name of [...Object.keys(apiEnvSchema.shape), ...API_ENV_NAMES]) {
      expect(api, name).toContain(`\`${name}\``);
    }
    expect(section("### Migration process (`node dist/migrate.js`)")).toContain(
      "`OWNER_DATABASE_URL`",
    );
    const web = section("### Web build (`vite build`, the image's build stage)");
    for (const name of ["WHENTURE_PROFILE", "WHENTURE_ENV"]) {
      expect(web, name).toContain(`\`${name}\``);
    }
    expect(guide).not.toContain("WEB_OIDC");
  });

  it("says the file bucket is private, its own, and read only by the API", () => {
    const bucket = section("### The file bucket");
    expect(bucket).toMatch(/The bucket is private, with no public access/);
    expect(bucket).toMatch(/Each environment\s+has its own bucket/);
    expect(bucket).toContain("../adr/0005-booking-files.md");
  });

  it("names the database login of each process", () => {
    const logins = section("## Database logins");
    expect(logins).toMatch(/\| API \(`node dist\/main\.js`\) \| [^|\n]*`whenture_api`[^|\n]*\|/);
    expect(logins).toMatch(/\| Migration \(`node dist\/migrate\.js`\) \| The owner \|/);
    expect(logins).toContain("packages/db/sql/roles.sql");
  });

  it("lists the OpenID Connect settings E1b must supply", () => {
    const supply = section("### What E1b must supply");
    for (const item of [
      "OIDC_ISSUER",
      "OIDC_CLIENT_ID",
      "OIDC_CLIENT_SECRET",
      "OIDC_AUDIENCE",
      "OIDC_JWKS_URL",
      "APP_ORIGIN",
      "/v1/auth/callback",
      "openid email profile",
      "PKCE",
    ]) {
      expect(supply, item).toContain(item);
    }
  });

  it("says how to end all of one person's sessions", () => {
    const settings = section("## OpenID Connect settings");
    expect(settings).toMatch(/end all of one person's sessions/);
    expect(settings).toMatch(/DELETE FROM app\.auth_session\s+WHERE identity_id IN/);
  });

  it("explains how to select the cloud profile for the build and at runtime", () => {
    const profile = section("## The profile");
    expect(profile).toMatch(/\*\*Web build \(build time\)\.\*\*[\s\S]*`WHENTURE_PROFILE=cloud`/);
    expect(profile).toMatch(/\*\*API \(runtime\)\.\*\*[\s\S]*`WHENTURE_PROFILE=cloud`/);
  });

  it("names no provider and uses no em or en dash", () => {
    expect(namedProviders(guide)).toEqual([]);
    // En dash and em dash, by code point.
    const dashes = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
    expect(guide).not.toMatch(dashes);
  });

  it("the provider check would catch a provider", () => {
    for (const sample of ["Deploy on AWS", "use google sign-in", "a Neon database", "Fly.io app"]) {
      expect(namedProviders(sample), sample).not.toEqual([]);
    }
    expect(namedProviders("an OCI image on any host, rendered and neon-free")).toEqual([]);
  });
});
