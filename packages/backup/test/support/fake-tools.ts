import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Writes an executable shell script into a fresh temp folder and returns its path. */
export async function fakeTool(name: string, body: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "whenture-fake-tool-"));
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}
