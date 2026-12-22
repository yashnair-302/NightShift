/*
 * Runs one job in its own process, for the crash tests. Tirion, gh, Docker and SonarQube are fakes:
 *   node fixer-process.ts <root> <settings.json> <plan folder> <services folder> <fixer|all>
 * With "fixer", only the worktrees and the fixer are real. With "all", every step is.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { createFileCheckpointStore } from "../../src/checkpoint-store.ts";
import { createPorts } from "../../src/cli.ts";
import { startCrew } from "../../src/crew.ts";
import { loadSettings } from "../../src/settings.ts";
import { createFileStepLog } from "../../src/step-log.ts";
import { readGitHub, seamsFor, sonarAnswer } from "../fake-services.ts";
import { GIT } from "../find-git.ts";
import { allStubPorts } from "../stub-ports.ts";

const [root = "", settingsFile = "", planFolder = "", services = "", realSteps] = process.argv.slice(2);
const log = createFileStepLog(path.join(root, "runs"));
const stateFolder = path.join(root, "state");

globalThis.fetch = async (url) => {
  const { origin } = await readGitHub(services);
  const branch = "refs/heads/nightshift/crash-job";
  const commit = execFileSync(GIT, ["rev-parse", branch], { cwd: origin, encoding: "utf8" }).trim();
  return Response.json(sonarAnswer(new URL(String(url)).pathname.slice(1), commit));
};

const settings = await loadSettings(settingsFile);
const ports = createPorts({ settings, settingsFile, stateFolder, log, seams: seamsFor(services, planFolder) });
const { tests, skeptic, pullRequests, summaries } = allStubPorts();
const job = { id: "crash-job", title: "Survive a crash", instructions: "Fix it.", mayMergeAlone: true };
const results = await startCrew([job], {
  ports: realSteps === "all" ? ports : { ...ports, tests, skeptic, pullRequests, summaries },
  checkpoints: createFileCheckpointStore(stateFolder),
  log,
});
console.log(JSON.stringify(results));
