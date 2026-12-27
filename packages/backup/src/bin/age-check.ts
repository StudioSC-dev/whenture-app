import { checkBackupAge, parseAgeCheckConfig } from "../age-check.ts";
import { runCommand } from "./run.ts";

await runCommand(async (log, makeStore) => {
  const config = parseAgeCheckConfig(process.env);
  const result = await checkBackupAge(makeStore(config.s3), config.maxAgeHours);
  log(
    `backup age ok: ${result.dumpKey} is ${result.ageHours.toFixed(1)} hours old (limit ${config.maxAgeHours})`,
  );
});
