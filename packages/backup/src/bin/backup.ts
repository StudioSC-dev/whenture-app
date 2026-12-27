import { parseBackupConfig, runBackup } from "../backup.ts";
import { runCommand } from "./run.ts";

await runCommand(async (log, makeStore) => {
  const config = parseBackupConfig(process.env);
  await runBackup(config, { store: makeStore(config.s3), log });
});
