import type { S3BlobConfig } from "@whenture/adapters/s3-blob";
import { S3BlobStore } from "@whenture/adapters/s3-blob";
import { redactSecrets } from "../env.ts";

/** Runs one command: logs to stdout, prints a failure to stderr with secrets removed, sets the exit code. */
export async function runCommand(
  body: (
    log: (line: string) => void,
    makeStore: (config: S3BlobConfig) => S3BlobStore,
  ) => Promise<void>,
): Promise<void> {
  const stores: S3BlobStore[] = [];
  try {
    await body(
      (line) => console.log(redactSecrets(line, process.env)),
      (config) => {
        const store = new S3BlobStore(config);
        stores.push(store);
        return store;
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "failed";
    console.error(redactSecrets(message, process.env));
    process.exitCode = 1;
  } finally {
    for (const store of stores) store.destroy();
  }
}
