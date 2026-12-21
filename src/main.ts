import { createFileCheckpointStore } from "./checkpoint-store.ts";
import { startCrew } from "./crew.ts";
import { createFileStepLog } from "./step-log.ts";
import { createStubPorts } from "./stub-ports.ts";

const [id, title] = process.argv.slice(2);
const jobs = id === undefined ? [] : [{ id, title: title ?? id }];

const results = await startCrew(jobs, {
  ports: createStubPorts(),
  checkpoints: createFileCheckpointStore("state"),
  log: createFileStepLog("runs"),
});

for (const result of results) {
  console.log(
    result.finished
      ? `${result.state.job.id}: ${result.state.outcome}`
      : `${result.jobId}: unfinished (${result.error})`,
  );
}
process.exitCode = results.every((result) => result.finished) ? 0 : 1;
