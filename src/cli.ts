import path from "node:path";
import { createAgent } from "./agent.ts";
import { createFileCheckpointStore } from "./checkpoint-store.ts";
import { createClaudeProvider } from "./claude-provider.ts";
import { startCrew, type JobResult } from "./crew.ts";
import { createFixer } from "./fixer.ts";
import { createGit, listFiles } from "./git.ts";
import type { Ports } from "./ports.ts";
import { scout, SCOUT_INSTRUCTIONS, writeScoutResult, type Base } from "./scout.ts";
import { loadJob, loadSettings, type Settings } from "./settings.ts";
import { SetupError } from "./setup-error.ts";
import { createSonarClient, readSonarToken } from "./sonar.ts";
import { createFileStepLog, type StepLog } from "./step-log.ts";
import { createStubPorts } from "./stub-ports.ts";
import { createTirionRunner } from "./tirion.ts";
import { createWorktrees } from "./worktrees.ts";

const USAGE = `Usage: node dist/main.js <settings.json> [job.json]
       node dist/main.js scout <settings.json> <output folder>`;

export interface RealPortOptions {
  settings: Settings;
  stateFolder: string;
  log: StepLog;
  /** See TirionOptions; only tests set it. */
  leadingArguments?: readonly string[];
}

/** The real worktrees and fixer. The other steps are still stubs. */
export function createPorts({ settings, stateFolder, log, leadingArguments = [] }: RealPortOptions): Ports {
  const worktrees = createWorktrees({ ...settings, recordsFolder: path.join(stateFolder, "worktrees") });
  const runTirion = createTirionRunner({ ...settings, executable: settings.tirionExecutable, leadingArguments });
  const { waitSeconds } = settings;
  return {
    ...createStubPorts(),
    worktrees,
    fixer: createFixer({ worktrees, runTirion, log, stateFolder: path.join(stateFolder, "fixer"), waitSeconds }),
  };
}

function describe(result: JobResult): string {
  return result.finished
    ? `${result.state.job.id}: ${result.state.outcome}`
    : `${result.jobId}: unfinished (${result.error})`;
}

async function readBase({ gitExecutable, targetRepo, baseBranch }: Settings): Promise<Base> {
  const git = createGit(gitExecutable);
  const output = await git(["rev-parse", "--verify", `refs/heads/${baseBranch}^{commit}`], { cwd: targetRepo });
  const commit = output.trim();
  return { commit, files: await listFiles(git, targetRepo, commit) };
}

export interface ScoutCommandOptions {
  settings: Settings;
  outputFolder: string;
  log: StepLog;
  /** See ClaudeOptions; only tests set it. */
  leadingArguments?: readonly string[];
}

/** Finds the jobs and writes them to the output folder. */
export async function runScout({ settings, outputFolder, log, leadingArguments = [] }: ScoutCommandOptions): Promise<void> {
  const { claudeExecutable, scoutModel, timeLimitSeconds, waitSeconds, sonarProjectKey } = settings;
  const provider = createClaudeProvider({ executable: claudeExecutable, leadingArguments, model: scoutModel, timeLimitSeconds });
  const agent = { id: "debt-scout", name: "Debt scout", instructions: SCOUT_INSTRUCTIONS };
  const result = await scout({
    sonar: createSonarClient({ projectKey: sonarProjectKey, token: readSonarToken() }),
    base: await readBase(settings),
    ask: createAgent({ ...agent, provider, log, waitSeconds }),
    log,
  });
  await writeScoutResult(outputFolder, result);
  for (const { file, rule, reason } of result.skipped) {
    console.log(`skipped ${rule} in ${file ?? "the project"}: ${reason}`);
  }
  console.log(`${result.jobs.length} jobs written to ${outputFolder}, ${result.skipped.length} skipped`);
}

async function scoutCommand([settingsFile, outputFolder]: readonly string[], root: string): Promise<number> {
  if (settingsFile === undefined || outputFolder === undefined) {
    throw new SetupError(USAGE);
  }
  const settings = await loadSettings(settingsFile);
  const log = createFileStepLog(path.join(root, "runs"));
  try {
    await runScout({ settings, outputFolder: path.resolve(root, outputFolder), log });
    return 0;
  } catch (error) {
    const { message } = error as Error;
    await log.write({ jobId: "scout", step: "scout", attempt: 1, event: "failed", detail: message });
    if (error instanceof SetupError) {
      throw error;
    }
    console.error(`The scout failed: ${message}`);
    return 1;
  }
}

async function run([settingsFile, jobFile]: readonly string[], root: string): Promise<number> {
  if (settingsFile === undefined) {
    throw new SetupError(USAGE);
  }
  const settings = await loadSettings(settingsFile);
  const jobs = jobFile === undefined ? [] : [await loadJob(jobFile)];
  const stateFolder = path.join(root, "state");
  const log = createFileStepLog(path.join(root, "runs"));
  const results = await startCrew(jobs, {
    ports: createPorts({ settings, stateFolder, log }),
    checkpoints: createFileCheckpointStore(stateFolder),
    log,
  });
  for (const result of results) {
    console.log(describe(result));
  }
  const stop = results.find((result) => !result.finished && result.stopsCrew);
  if (stop !== undefined && !stop.finished) {
    throw new SetupError(`The crew stopped, because this needs you: ${stop.error}`);
  }
  return results.every((result) => result.finished) ? 0 : 1;
}

/** Returns the exit code: 0 for all done, 1 for an unfinished job, 2 for something only a person can fix. */
export async function runCli(args: readonly string[], root: string = process.cwd()): Promise<number> {
  try {
    return args[0] === "scout" ? await scoutCommand(args.slice(1), root) : await run(args, root);
  } catch (error) {
    if (error instanceof SetupError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}
