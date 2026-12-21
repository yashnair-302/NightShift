/*
 * Runs one job with real worktrees and the fake Tirion in its own process, for the crash tests:
 *   node fixer-process.ts <root> <settings.json> <fake Tirion> <plan folder>
 */
import path from "node:path";
import { createFileCheckpointStore } from "../../src/checkpoint-store.ts";
import { createPorts } from "../../src/cli.ts";
import { startCrew } from "../../src/crew.ts";
import { loadSettings } from "../../src/settings.ts";
import { createFileStepLog } from "../../src/step-log.ts";

const [root = "", settingsFile = "", ...leadingArguments] = process.argv.slice(2);
const log = createFileStepLog(path.join(root, "runs"));
const stateFolder = path.join(root, "state");

const results = await startCrew([{ id: "crash-job", title: "Survive a crash", instructions: "Fix it." }], {
  ports: createPorts({ settings: await loadSettings(settingsFile), stateFolder, log, leadingArguments }),
  checkpoints: createFileCheckpointStore(stateFolder),
  log,
});
console.log(JSON.stringify(results));
