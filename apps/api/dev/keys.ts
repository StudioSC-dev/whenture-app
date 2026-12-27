import { relative } from "node:path";
import { devRefusal } from "./guard.ts";
import { DEV_DIR, writeDevKeys } from "./issuer.ts";

const refusal = devRefusal(process.env);
if (refusal) {
  console.error(`dev:keys: ${refusal}`);
  process.exit(1);
}

const files = await writeDevKeys(DEV_DIR);
const shown = (path: string) => relative(process.cwd(), path);
console.log(`dev:keys: wrote an ES256 key pair (kid ${files.kid})`);
console.log(`  private key: ${shown(files.privateKeyPath)}`);
console.log(`  public key:  ${shown(files.publicKeyPath)}`);
console.log(`  JWKS:        ${shown(files.jwksPath)} (set OIDC_JWKS_FILE to this)`);
