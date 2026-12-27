import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { generateClientSchemas } from "../sync/client-schemas.ts";

// Writes the PowerSync client schemas. `--out <dir>` writes them somewhere else (the staleness test).
const { values } = parseArgs({ options: { out: { type: "string" } } });
const out = resolve(values.out ?? join(import.meta.dirname, "..", "sync", "generated"));

const { typescript, swift } = generateClientSchemas();
await mkdir(out, { recursive: true });
await writeFile(join(out, "schema.ts"), typescript);
await writeFile(join(out, "Schema.swift"), swift);
console.log(`client schemas written to ${out}`);
