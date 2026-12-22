import path from "node:path";
import { createAgent } from "./agent.ts";
import { BABYSITTER_INSTRUCTIONS, createBabysitter } from "./babysitter.ts";
import { createFileCheckpointStore } from "./checkpoint-store.ts";
import { createClaudeProvider } from "./claude-provider.ts";
import { systemClock } from "./clock.ts";
import { createTestRunner } from "./container-tests.ts";
import { createContainerFolders } from "./container-folder.ts";
import { runJob, startCrew, type JobResult } from "./crew.ts";
import { DEPENDENCY_SCOUT_INSTRUCTIONS, scoutDependencies } from "./dependency-scout.ts";
import { FOREMAN_INSTRUCTIONS, orderJobs } from "./foreman.ts";
import { createLockfileMaker } from "./lockfile.ts";
import { createFileQueue } from "./queue.ts";
import { parseUntil, runShift, type ShiftReport, type ShiftScouts } from "./shift.ts";
import { finalStateOf } from "./workflow.ts";
import { createChangeReader, type ChangeReader } from "./diff.ts";
import { createFixer } from "./fixer.ts";
import { createGateCheck } from "./gate.ts";
import { listFiles } from "./git.ts";
import type { JobQueue, Ports } from "./ports.ts";
import { describeReport, watchPullRequests, type PullRequestReport } from "./pull-request-watch.ts";
import { createPullRequests } from "./pull-requests.ts";
import { scout, SCOUT_INSTRUCTIONS, writeScoutResult, type Base } from "./scout.ts";
import { checkServices, createServices, type TestSeams } from "./services.ts";
import { loadJob, loadSettings, readAutoMerge, type Settings } from "./settings.ts";
import { SetupError } from "./setup-error.ts";
import { createSkeptic, SKEPTIC_INSTRUCTIONS } from "./skeptic.ts";
import { createSonarClient, readSonarToken } from "./sonar.ts";
import { createFileStepLog, type StepLog } from "./step-log.ts";
import { createStubPorts } from "./stub-ports.ts";
import { createSummaries } from "./summary.ts";
import { createTirionRunner } from "./tirion.ts";
import { createWorktrees } from "./worktrees.ts";

const USAGE = `Usage: node dist/main.js <settings.json> [job.json]
       node dist/main.js scout <settings.json> <output folder>
       node dist/main.js babysit <settings.json>
       node dist/main.js shift <settings.json> --until <HH:MM or date and time>`;

export interface RealPortOptions {
  settings: Settings;
  /** Where the settings came from, to read `autoMerge` again before a merge. */
  settingsFile: string;
  stateFolder: string;
  log: StepLog;
  seams?: TestSeams;
  /** The shift's queue; a single job uses a stand-in. */
  queue?: JobQueue;
}

/** The two agents that look at a change, each with its own model. */
function createReviewers({ settings, log, seams = {} }: RealPortOptions, changes: ChangeReader): Pick<Ports, "babysitter" | "skeptic"> {
  const { claudeExecutable, babysitterModel, skepticModel, timeLimitSeconds, waitSeconds } = settings;
  const { claudeArguments: leadingArguments = [], clock = systemClock } = seams;
  const agent = (id: string, name: string, instructions: string, model: string) => {
    const provider = createClaudeProvider({ executable: claudeExecutable, leadingArguments, model, timeLimitSeconds, now: () => clock.now() });
    return createAgent({ id, name, instructions, provider, log, waitSeconds, clock });
  };
  return {
    babysitter: createBabysitter({ changes, log, ask: agent("babysitter", "Pull request babysitter", BABYSITTER_INSTRUCTIONS, babysitterModel) }),
    skeptic: createSkeptic({ changes, log, ask: agent("skeptic", "Skeptic", SKEPTIC_INSTRUCTIONS, skepticModel) }),
  };
}

/** The real steps. Only the queue is a stand-in outside a shift. */
export function createPorts(options: RealPortOptions): Ports {
  const { settings, settingsFile, stateFolder, log, seams = {}, queue } = options;
  const { waitSeconds, targetRepo, gateTimeLimitSeconds, sonarProjectKey, installTimeLimitSeconds } = settings;
  const { git, github, remote, container, patiently } = createServices(settings, seams);
  const worktrees = createWorktrees({
    ...settings, recordsFolder: path.join(stateFolder, "worktrees"), fetchBase: () => patiently(() => remote.fetchBase()),
  });
  const leadingArguments = seams.tirionArguments ?? [];
  const runTirion = createTirionRunner({ ...settings, executable: settings.tirionExecutable, leadingArguments });
  const changes = createChangeReader(git, targetRepo);
  const clock = seams.clock === undefined ? {} : { clock: seams.clock };
  const sonar = createSonarClient({ projectKey: sonarProjectKey, token: readSonarToken(), ...clock });
  const archives = path.join(stateFolder, "archives");
  const lockfiles = createLockfileMaker({ folders: createContainerFolders(container, archives), git, targetRepo, installTimeLimitSeconds });
  return {
    ...createStubPorts(),
    ...(queue === undefined ? {} : { queue }),
    worktrees,
    fixer: createFixer({ worktrees, runTirion, log, stateFolder: path.join(stateFolder, "fixer"), waitSeconds, lockfiles }),
    tests: createTestRunner({
      container,
      git,
      targetRepo,
      changes,
      projectFolder: settings.containerProjectFolder,
      commands: settings.testCommands,
      timeLimitSeconds: settings.testTimeLimitSeconds,
      installTimeLimitSeconds,
      temporaryFolder: archives,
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
    summaries: createSummaries({ changes, limits: settings }),
    ...createReviewers(options, changes),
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

export interface ShiftCommandOptions {
  settings: Settings;
  settingsFile: string;
  stateFolder: string;
  log: StepLog;
  until: Date;
  seams?: TestSeams;
}

/** Both scouts, the foreman and the queue of jobs, until the end time, then the pull request recheck. */
export async function runNightShift(options: ShiftCommandOptions): Promise<ShiftReport> {
  const { settings, settingsFile, stateFolder, log, until, seams = {} } = options;
  const { clock = systemClock, claudeArguments: leadingArguments = [] } = seams;
  const { claudeExecutable, scoutModel, timeLimitSeconds, waitSeconds, sonarProjectKey } = settings;
  const checkpoints = createFileCheckpointStore(stateFolder);
  const hasFinished = async (jobId: string) => finalStateOf((await checkpoints.load(jobId))?.checkpoint ?? null) !== undefined;
  const queue = createFileQueue({ file: path.join(stateFolder, "queue.json"), hasFinished, clock });
  const ports = createPorts({ settings, settingsFile, stateFolder, log, seams, queue });
  // The scouts and the foreman share the scout's model.
  const agent = (id: string, name: string, instructions: string) => {
    const provider = createClaudeProvider({ executable: claudeExecutable, leadingArguments, model: scoutModel, timeLimitSeconds, now: () => clock.now() });
    return createAgent({ id, name, instructions, provider, log, waitSeconds, clock });
  };
  const { git, container } = createServices(settings, seams);
  const sonar = createSonarClient({ projectKey: sonarProjectKey, token: readSonarToken(), clock });
  const scouts: ShiftScouts = {
    base: () => readBase(settings, seams),
    async debt(base) {
      const result = await scout({ sonar, base, ask: agent("debt-scout", "Debt scout", SCOUT_INSTRUCTIONS), log });
      await writeScoutResult(path.join(stateFolder, "scouts", "debt"), result);
      return result;
    },
    async dependencies(base) {
      const result = await scoutDependencies({
        container,
        folders: createContainerFolders(container, path.join(stateFolder, "archives")),
        git,
        targetRepo: settings.targetRepo,
        projectFolder: settings.containerProjectFolder,
        installTimeLimitSeconds: settings.installTimeLimitSeconds,
        base,
        ask: agent("dependency-scout", "Dependency scout", DEPENDENCY_SCOUT_INSTRUCTIONS),
        log,
        clock,
      });
      await writeScoutResult(path.join(stateFolder, "scouts", "dependencies"), result, "deps-");
      return result;
    },
  };
  const foreman = agent("foreman", "Foreman", FOREMAN_INSTRUCTIONS);
  return runShift({
    until,
    clock,
    log,
    scouts,
    foreman: (jobs) => orderJobs(jobs, foreman, log),
    queue,
    runJob: (job) => runJob(job, { ports, checkpoints, log }),
    recheck: async () => void (await runBabysit({ settings, stateFolder, seams })),
    idleWaitSeconds: settings.idleWaitSeconds,
    say: (line) => console.log(line),
  });
}

async function shiftCommand(args: readonly string[], root: string, seams: TestSeams): Promise<number> {
  const [settingsFile, flag, time] = args;
  if (settingsFile === undefined || flag !== "--until" || time === undefined || args.length !== 3) {
    throw new SetupError(USAGE);
  }
  const settings = await loadSettings(settingsFile);
  const clock = seams.clock ?? systemClock;
  const until = parseUntil(time, clock.now());
  // The setup is checked once; a problem later stops the shift in the same way.
  await checkServices(settings, createServices(settings, seams));
  const log = createFileStepLog(path.join(root, "runs"), () => clock.now());
  await runNightShift({ settings, settingsFile, stateFolder: path.join(root, "state"), log, until, seams });
  return 0;
}

const COMMANDS = new Map([["scout", scoutCommand], ["babysit", babysitCommand], ["shift", shiftCommand]]);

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
