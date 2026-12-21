import path from "node:path";
import { createAgent } from "./agent.ts";
import { BABYSITTER_INSTRUCTIONS, createBabysitter } from "./babysitter.ts";
import { createFileCheckpointStore } from "./checkpoint-store.ts";
import { createClaudeProvider } from "./claude-provider.ts";
import { systemClock } from "./clock.ts";
import { createTestRunner } from "./container-tests.ts";
import { startCrew, type JobResult } from "./crew.ts";
import { createChangeReader, type ChangeReader } from "./diff.ts";
import { createFixer } from "./fixer.ts";
import { createGateCheck } from "./gate.ts";
import { listFiles } from "./git.ts";
import type { Babysitter, Ports } from "./ports.ts";
import { describeReport, watchPullRequests, type PullRequestReport } from "./pull-request-watch.ts";
import { createPullRequests } from "./pull-requests.ts";
import { scout, SCOUT_INSTRUCTIONS, writeScoutResult, type Base } from "./scout.ts";
import { checkServices, createServices, type TestSeams } from "./services.ts";
import { loadJob, loadSettings, readAutoMerge, type Settings } from "./settings.ts";
import { SetupError } from "./setup-error.ts";
import { createSonarClient, readSonarToken } from "./sonar.ts";
import { createFileStepLog, type StepLog } from "./step-log.ts";
import { createStubPorts } from "./stub-ports.ts";
import { createSummaries } from "./summary.ts";
import { createTirionRunner } from "./tirion.ts";
import { createWorktrees } from "./worktrees.ts";

const USAGE = `Usage: node dist/main.js <settings.json> [job.json]
       node dist/main.js scout <settings.json> <output folder>
       node dist/main.js babysit <settings.json>`;

export interface RealPortOptions {
  settings: Settings;
  /** Where the settings came from, to read `autoMerge` again before a merge. */
  settingsFile: string;
  stateFolder: string;
  log: StepLog;
  seams?: TestSeams;
}

function createRealBabysitter({ settings, log, seams = {} }: RealPortOptions, changes: ChangeReader): Babysitter {
  const { claudeExecutable, babysitterModel, timeLimitSeconds, waitSeconds } = settings;
  const { claudeArguments: leadingArguments = [], clock = systemClock } = seams;
  const provider = createClaudeProvider({
    executable: claudeExecutable, leadingArguments, model: babysitterModel, timeLimitSeconds, now: () => clock.now(),
  });
  const agent = { id: "babysitter", name: "Pull request babysitter", instructions: BABYSITTER_INSTRUCTIONS };
  return createBabysitter({ changes, log, ask: createAgent({ ...agent, provider, log, waitSeconds, clock }) });
}

/** The real steps. Only the queue and the skeptic are still stubs. */
export function createPorts(options: RealPortOptions): Ports {
  const { settings, settingsFile, stateFolder, log, seams = {} } = options;
  const { waitSeconds, targetRepo, gateTimeLimitSeconds, sonarProjectKey } = settings;
  const { git, github, remote, container, patiently } = createServices(settings, seams);
  const worktrees = createWorktrees({
    ...settings, recordsFolder: path.join(stateFolder, "worktrees"), fetchBase: () => patiently(() => remote.fetchBase()),
  });
  const leadingArguments = seams.tirionArguments ?? [];
  const runTirion = createTirionRunner({ ...settings, executable: settings.tirionExecutable, leadingArguments });
  const changes = createChangeReader(git, targetRepo);
  const clock = seams.clock === undefined ? {} : { clock: seams.clock };
  const sonar = createSonarClient({ projectKey: sonarProjectKey, token: readSonarToken(), ...clock });
  return {
    ...createStubPorts(),
    worktrees,
    fixer: createFixer({ worktrees, runTirion, log, stateFolder: path.join(stateFolder, "fixer"), waitSeconds }),
    tests: createTestRunner({
      container,
      git,
      targetRepo,
      changes,
      projectFolder: settings.containerProjectFolder,
      commands: settings.testCommands,
      timeLimitSeconds: settings.testTimeLimitSeconds,
      temporaryFolder: path.join(stateFolder, "archives"),
    }),
    pullRequests: createPullRequests({
      ...settings,
      ...clock,
      github,
      remote,
      changes,
      patiently,
      limits: settings,
      waitForGate: createGateCheck({ sonar, timeLimitSeconds: gateTimeLimitSeconds, ...clock }),
      readAutoMerge: () => readAutoMerge(settingsFile),
    }),
    // Set this to true together with the real skeptic.
    summaries: createSummaries({ changes, limits: settings, hasRealSkeptic: false }),
    babysitter: createRealBabysitter(options, changes),
  };
}

function describe(result: JobResult): string {
  if (!result.finished) {
    return `${result.jobId}: unfinished (${result.error})`;
  }
  const { job, outcome, parkReason, prUrl } = result.state;
  const reason = parkReason === null ? "" : ` (${parkReason.split("\n")[0]})`;
  return `${job.id}: ${outcome}${reason}${prUrl === null ? "" : ` ${prUrl}`}`;
}

async function readBase(settings: Settings, seams: TestSeams): Promise<Base> {
  const { git, remote, patiently } = createServices(settings, seams);
  const commit = await patiently(() => remote.fetchBase());
  return { commit, files: await listFiles(git, settings.targetRepo, commit) };
}

export interface ScoutCommandOptions {
  settings: Settings;
  outputFolder: string;
  log: StepLog;
  seams?: TestSeams;
}

/** Finds the jobs and writes them to the output folder. */
export async function runScout({ settings, outputFolder, log, seams = {} }: ScoutCommandOptions): Promise<void> {
  const leadingArguments = seams.claudeArguments ?? [];
  const { claudeExecutable, scoutModel, timeLimitSeconds, waitSeconds, sonarProjectKey } = settings;
  const provider = createClaudeProvider({ executable: claudeExecutable, leadingArguments, model: scoutModel, timeLimitSeconds });
  const agent = { id: "debt-scout", name: "Debt scout", instructions: SCOUT_INSTRUCTIONS };
  const result = await scout({
    sonar: createSonarClient({ projectKey: sonarProjectKey, token: readSonarToken() }),
    base: await readBase(settings, seams),
    ask: createAgent({ ...agent, provider, log, waitSeconds }),
    log,
  });
  await writeScoutResult(outputFolder, result);
  for (const { file, rule, reason } of result.skipped) {
    console.log(`skipped ${rule} in ${file ?? "the project"}: ${reason}`);
  }
  console.log(`${result.jobs.length} jobs written to ${outputFolder}, ${result.skipped.length} skipped`);
}

async function scoutCommand([settingsFile, outputFolder]: readonly string[], root: string, seams: TestSeams): Promise<number> {
  if (settingsFile === undefined || outputFolder === undefined) {
    throw new SetupError(USAGE);
  }
  const settings = await loadSettings(settingsFile);
  const log = createFileStepLog(path.join(root, "runs"));
  try {
    await runScout({ settings, outputFolder: path.resolve(root, outputFolder), log, seams });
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

export interface BabysitCommandOptions {
  settings: Settings;
  stateFolder: string;
  seams?: TestSeams;
}

/** Looks at the pull requests of all finished jobs, writes the outcome and prints a line for each. It only reads. */
export async function runBabysit({ settings, stateFolder, seams = {} }: BabysitCommandOptions): Promise<PullRequestReport[]> {
  const { github, patiently } = createServices(settings, seams);
  const { clock = systemClock } = seams;
  const sonar = createSonarClient({ projectKey: settings.sonarProjectKey, token: readSonarToken(), clock });
  const reports = await watchPullRequests({
    checkpoints: createFileCheckpointStore(stateFolder),
    github,
    place: settings,
    // Without any time, the gate is read exactly once.
    readGate: createGateCheck({ sonar, timeLimitSeconds: 0, clock }),
    patiently,
    stateFolder,
    clock,
  });
  for (const report of reports) {
    console.log(describeReport(report));
  }
  return reports;
}

async function babysitCommand([settingsFile]: readonly string[], root: string, seams: TestSeams): Promise<number> {
  if (settingsFile === undefined) {
    throw new SetupError(USAGE);
  }
  const settings = await loadSettings(settingsFile);
  const reports = await runBabysit({ settings, stateFolder: path.join(root, "state"), seams });
  return reports.some(({ state }) => state === "unreadable") ? 1 : 0;
}

async function run([settingsFile, jobFile]: readonly string[], root: string, seams: TestSeams): Promise<number> {
  if (settingsFile === undefined) {
    throw new SetupError(USAGE);
  }
  const settings = await loadSettings(settingsFile);
  const jobs = jobFile === undefined ? [] : [await loadJob(jobFile)];
  await checkServices(settings, createServices(settings, seams));
  const stateFolder = path.join(root, "state");
  const log = createFileStepLog(path.join(root, "runs"));
  const results = await startCrew(jobs, {
    ports: createPorts({ settings, settingsFile, stateFolder, log, seams }),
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

const COMMANDS = new Map([["scout", scoutCommand], ["babysit", babysitCommand]]);

/**
 * Returns the exit code: 0 for all done, 1 for an unfinished job or an unreadable pull request, 2 for something only
 * a person can fix.
 */
export async function runCli(args: readonly string[], root: string = process.cwd(), seams: TestSeams = {}): Promise<number> {
  try {
    const command = COMMANDS.get(args[0] ?? "");
    return command === undefined ? await run(args, root, seams) : await command(args.slice(1), root, seams);
  } catch (error) {
    if (error instanceof SetupError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}
