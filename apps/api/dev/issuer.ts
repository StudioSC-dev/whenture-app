import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  importJWK,
  type JWK,
  SignJWT,
} from "jose";

/** The dev issuer's `iss`. `db:dev-api` and `perf-api.sql` link users to this issuer. */
export const DEV_ISSUER = "https://dev.whenture.local";
/** The `aud` dev tokens carry; set `OIDC_AUDIENCE` to this when using the dev issuer. */
export const DEV_AUDIENCE = "whenture-api";
export const DEFAULT_TTL = "15m";
/** `apps/api/.dev/`, gitignored. The dev commands write here; tests use a temp folder instead. */
export const DEV_DIR = fileURLToPath(new URL("../.dev/", import.meta.url));

export const PRIVATE_KEY_FILE = "private.jwk.json";
export const PUBLIC_KEY_FILE = "public.jwk.json";
export const JWKS_FILE = "jwks.json";

export interface DevKeyFiles {
  privateKeyPath: string;
  publicKeyPath: string;
  /** Point `OIDC_JWKS_FILE` here. */
  jwksPath: string;
  kid: string;
}

/**
 * Writes a fresh ES256 key pair and a JWKS holding the public key into `dir`, replacing what is
 * there. The private key file is readable by its owner only. Not guarded: the dev commands check
 * `WHENTURE_ENV`, tests and the budget run call this with a temp folder.
 */
export async function writeDevKeys(dir: string): Promise<DevKeyFiles> {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(publicJwk);
  const meta = { kid, alg: "ES256", use: "sig" };
  const privateJwk = { ...(await exportJWK(privateKey)), ...meta };
  const publicWithMeta = { ...publicJwk, ...meta };

  await mkdir(dir, { recursive: true, mode: 0o700 });
  const files: DevKeyFiles = {
    privateKeyPath: join(dir, PRIVATE_KEY_FILE),
    publicKeyPath: join(dir, PUBLIC_KEY_FILE),
    jwksPath: join(dir, JWKS_FILE),
    kid,
  };
  await writeFile(files.privateKeyPath, `${JSON.stringify(privateJwk, null, 2)}\n`, {
    mode: 0o600,
  });
  await writeFile(files.publicKeyPath, `${JSON.stringify(publicWithMeta, null, 2)}\n`);
  await writeFile(files.jwksPath, `${JSON.stringify({ keys: [publicWithMeta] }, null, 2)}\n`);
  return files;
}

const TTL = /^([1-9][0-9]*)([smhd])$/;
const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86_400 } as const;

/** `30s`, `15m`, `2h`, `1d` to seconds. Throws on anything else. */
export function parseTtl(ttl: string): number {
  const match = TTL.exec(ttl.trim());
  const unit = match?.[2] as keyof typeof UNIT_SECONDS | undefined;
  if (!match || unit === undefined) {
    throw new Error(`invalid ttl "${ttl}": use a whole number and s, m, h or d, like 15m`);
  }
  return Number(match[1]) * UNIT_SECONDS[unit];
}

export interface DevTokenOptions {
  /** Folder that holds the key pair from `writeDevKeys`. */
  dir: string;
  subject: string;
  email?: string | undefined;
  /** Default `15m`. */
  ttl?: string | undefined;
  issuer?: string | undefined;
  audience?: string | undefined;
  /** Issue time. Default now. */
  now?: Date | undefined;
}

/** Signs an ES256 JWT with the key in `dir`. Not guarded, like `writeDevKeys`. */
export async function signDevToken(options: DevTokenOptions): Promise<string> {
  const subject = options.subject.trim();
  if (subject === "") throw new Error("subject is required");
  const seconds = parseTtl(options.ttl ?? DEFAULT_TTL);
  const jwk = JSON.parse(await readFile(join(options.dir, PRIVATE_KEY_FILE), "utf8")) as JWK;
  if (typeof jwk.kid !== "string") throw new Error("private key file has no kid");
  const key = await importJWK(jwk, "ES256");
  const iat = Math.floor((options.now ?? new Date()).getTime() / 1000);
  const claims = options.email === undefined ? {} : { email: options.email };
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "ES256", kid: jwk.kid, typ: "JWT" })
    .setIssuer(options.issuer ?? DEV_ISSUER)
    .setAudience(options.audience ?? DEV_AUDIENCE)
    .setSubject(subject)
    .setIssuedAt(iat)
    .setExpirationTime(iat + seconds)
    .sign(key);
}
