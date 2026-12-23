import path from "node:path";
import { createAgent } from "./agent.ts";
import { createApprovals, type ApprovedPlan, type Approvals, type PlanLimits, type Waiting } from "./approvals.ts";
import { assertTerminal, createTerminal, runApprove, type Started, type Told } from "./approve.ts";
import { createChoices } from "./choices.ts";
import { ALREADY_SOLVED, tellProblem } from "./not-solved.ts";
import { nameJob } from "./simple-words.ts";
import { createLook } from "./still-there.ts";
import { BABYSITTER_INSTRUCTIONS, createBabysitter } from "./babysitter.ts";
import { createFileCheckpointStore } from "./checkpoint-store.ts";
import { createClaudeProvider } from "./claude-provider.ts";
import { systemClock } from "./clock.ts";
import { createTestRunner } from "./container-tests.ts";
import { createContainerFolders } from "./container-folder.ts";
import { createContainerPatience } from "./container-wait.ts";
import { runJob, startCrew, type JobResult } from "./crew.ts";
import { createBaseTests } from "./base-tests.ts";
import { countVulnerable, DEPENDENCY_SCOUT_INSTRUCTIONS, scoutDependencies, type FactsOptions } from "./dependency-scout.ts";
import { createFlakyChecks, FLAKY_FILE } from "./flaky-check.ts";
import { FOREMAN_INSTRUCTIONS, orderJobs } from "./foreman.ts";
import { startHeartbeat } from "./heartbeat.ts";
import { createLockfileMaker } from "./lockfile.ts";
import { askReporter, findSeenPulls, forgetParagraph, saveRecheck, writeDashboard, writeReport, type WrittenReport } from "./night-report.ts";
import { ensureIssue } from "./report-issue.ts";
import { createRebuilds, whyNotGood } from "./rebuild.ts";
import { rememberAnswers, rememberForAnHour, withoutAges } from "./remembered.ts";
import { REPORTER_INSTRUCTIONS } from "./reporter.ts";
import { CapReached } from "./shift-over.ts";
import { finishShift, openShift, queueFileOf, readShift } from "./shift-record.ts";
import { createShiftWatch } from "./shift-watch.ts";
import { describeSpent, whyCapped as whyCappedAt } from "./spending.ts";
import { lockState } from "./state-lock.ts";
import { createFileQueue } from "./queue.ts";
import { parseUntil, runShift, type ShiftReport, type ShiftScouts } from "./shift.ts";
import { finalStateOf } from "./workflow.ts";
import { createChangeReader, type ChangeReader } from "./diff.ts";
import { createFixer } from "./fixer.ts";
import { createGateCheck } from "./gate.ts";
import { containsCommit, createGit, listFiles } from "./git.ts";
import type { JobQueue, Ports } from "./ports.ts";
import { describeReport, watchPullRequests, type PullRequestReport } from "./pull-request-watch.ts";
import { createPullRequests } from "./pull-requests.ts";
import { scout, SCOUT_INSTRUCTIONS, writeScoutResult, type Base } from "./scout.ts";
import { checkServices, createServices, type TestSeams } from "./services.ts";
import { loadJob, loadSettings, readAutoMerge, type Settings } from "./settings.ts";
import { SetupError } from "./setup-error.ts";
import { createSkeptic, SKEPTIC_INSTRUCTIONS } from "./skeptic.ts";
import { removeOldWorktrees } from "./old-worktrees.ts";
import { createSonarClient, readSonarToken } from "./sonar.ts";
import { createFileStepLog, type StepLog } from "./step-log.ts";
import { createStubPorts } from "./stub-ports.ts";
import { createSummaries } from "./summary.ts";
import { createTestRecords } from "./test-record.ts";
import { createTirionRunner } from "./tirion.ts";
import { createWorktrees } from "./worktrees.ts";

const USAGE = `Usage: node dist/main.js <settings.json> [job.json]
       node dist/main.js scout <settings.json> <output folder>
       node dist/main.js babysit <settings.json>
       node dist/main.js shift <settings.json> --until <HH:MM or date and time>
       node dist/main.js report <settings.json>
       node dist/main.js dashboard <settings.json>
       node dist/main.js approve <settings.json>`;

/** The report never waits long for its paragraph. */
const REPORTER_LIMIT_SECONDS = 300;
/** Nor does a finished shift wait long for GitHub to take its issue. */
const ISSUE_LIMIT_MS = 10 * 60_000;
/** A shift for approved solutions ends after its last one. This only keeps a very long pause from holding the state for days. */
const LONGEST_APPROVED_MS = 12 * 60 * 60_000;

export interface RealPortOptions {
  settings: Settings;
  /** Where the settings came from, to read `autoMerge` again before a merge. */
  settingsFile: string;
  stateFolder: string;
  log: StepLog;
  seams?: TestSeams;
  /** The shift's queue; a single job uses a stand-in. */
  queue?: JobQueue;
  /** The shift's end time, which no pause may outlast. A single job has none. */
  endsAt?: Date;
}

/** The two agents that look at a change, each with its own model. */
function createReviewers({ settings, log, seams = {}, endsAt }: RealPortOptions, changes: ChangeReader): Pick<Ports, "babysitter" | "skeptic"> {
  const { claudeExecutable, babysitterModel, skepticModel, timeLimitSeconds, waitSeconds } = settings;
  const { claudeArguments: leadingArguments = [], clock = systemClock } = seams;
  const agent = (id: string, name: string, instructions: string, model: string) => {
    const provider = createClaudeProvider({ executable: claudeExecutable, leadingArguments, model, timeLimitSeconds, now: () => clock.now() });
    return createAgent({ id, name, instructions, provider, log, waitSeconds, clock, ...(endsAt === undefined ? {} : { endsAt }) });
  };
  return {
    babysitter: createBabysitter({ changes, log, ask: agent("babysitter", "Pull request babysitter", BABYSITTER_INSTRUCTIONS, babysitterModel) }),
    skeptic: createSkeptic({ changes, log, ask: agent("skeptic", "Skeptic", SKEPTIC_INSTRUCTIONS, skepticModel) }),
  };
}

/** The real steps. Only the queue is a stand-in outside a shift. */
export function createPorts(options: RealPortOptions): Ports {
  const { settings, settingsFile, stateFolder, log, seams = {}, queue, endsAt } = options;
  const { waitSeconds, targetRepo, gateTimeLimitSeconds, sonarProjectKey, installTimeLimitSeconds } = settings;
  const { git, github, remote, container, patiently } = createServices(settings, seams, endsAt);
  const worktrees = createWorktrees({
    ...settings, recordsFolder: path.join(stateFolder, "worktrees"), fetchBase: () => patiently(() => remote.fetchBase()),
  });
  const leadingArguments = seams.tirionArguments ?? [];
  const runTirion = createTirionRunner({ ...settings, executable: settings.tirionExecutable, leadingArguments });
  const changes = createChangeReader(git, targetRepo);
  const clock = seams.clock === undefined ? {} : { clock: seams.clock };
  const sonar = createSonarClient({ projectKey: sonarProjectKey, token: readSonarToken(), ...clock });
  const archives = path.join(stateFolder, "archives");
  // Only a shift waits for a container that is away.
  const inShift = endsAt === undefined ? {} : { endsAt, withContainer: createContainerPatience({ container, clock: seams.clock ?? systemClock, log, endsAt }) };
  const lockfiles = createLockfileMaker({ folders: createContainerFolders(container, archives), git, targetRepo, installTimeLimitSeconds });
  return {
    ...createStubPorts(),
    ...(queue === undefined ? {} : { queue }),
    worktrees,
    fixer: createFixer({
      worktrees, runTirion, log, stateFolder: path.join(stateFolder, "fixer"), waitSeconds, lockfiles, ...clock, ...inShift,
    }),
    tests: createTestRunner({
      ...inShift,
      records: createTestRecords(path.join(stateFolder, "tests")),
      log,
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

async function readBase(settings: Settings, seams: TestSeams, endsAt?: Date): Promise<Base> {
  const { git, remote, patiently } = createServices(settings, seams, endsAt);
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
  /** Prints a line for each pull request, unless told otherwise. */
  say?: (line: string) => void;
}

/** Looks at the pull requests of all finished jobs, writes the outcome and prints a line for each. It only reads. */
export async function runBabysit({ settings, stateFolder, seams = {}, say = (line) => console.log(line) }: BabysitCommandOptions): Promise<PullRequestReport[]> {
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
    say(describeReport(report));
  }
  return reports;
}

async function babysitCommand([settingsFile]: readonly string[], root: string, seams: TestSeams): Promise<number> {
  if (settingsFile === undefined) {
    throw new SetupError(USAGE);
  }
  const settings = await loadSettings(settingsFile);
  const stateFolder = path.join(root, "state");
  const reports = await runBabysit({ settings, stateFolder, seams });
  const damaged = await createFileCheckpointStore(stateFolder).damaged();
  for (const { jobId, reason } of damaged) {
    console.log(`${jobId}: ${reason}`);
  }
  return damaged.length > 0 || reports.some(({ state }) => state === "unreadable") ? 1 : 0;
}

/** Works with the state folder while no other process may. The lock is taken before any file is changed. */
async function withLockedState<T>(stateFolder: string, seams: TestSeams, work: () => Promise<T>): Promise<T> {
  const lock = await (seams.lockState ?? lockState)(stateFolder);
  try {
    return await work();
  } finally {
    await lock.release();
  }
}

async function run([settingsFile, jobFile]: readonly string[], root: string, seams: TestSeams): Promise<number> {
  if (settingsFile === undefined) {
    throw new SetupError(USAGE);
  }
  const settings = await loadSettings(settingsFile);
  const jobs = jobFile === undefined ? [] : [await loadJob(jobFile)];
  const stateFolder = path.join(root, "state");
  const results = await withLockedState(stateFolder, seams, async () => {
    await checkServices(settings, createServices(settings, seams));
    const log = createFileStepLog(path.join(root, "runs"));
    return startCrew(jobs, {
      ports: createPorts({ settings, settingsFile, stateFolder, log, seams }),
      checkpoints: createFileCheckpointStore(stateFolder),
      log,
    });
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

function showProblems({ problems }: Pick<WrittenReport, "problems">): void {
  for (const problem of problems) {
    console.error(`Not written: ${problem}`);
  }
}

/** Opens the shift's issue if there is none. Whatever goes wrong is only logged, because the report is already on disk. */
async function reportAsIssue(
  { facts }: Pick<WrittenReport, "facts">, { settings, seams, log, mayUpdate }: { settings: Settings; seams: TestSeams; log: StepLog; mayUpdate: boolean },
): Promise<void> {
  const about = { jobId: "reporter", step: "reporter", attempt: 1 } as const;
  const { clock = systemClock } = seams;
  const endsAt = new Date(clock.now().getTime() + ISSUE_LIMIT_MS);
  try {
    const done = await ensureIssue(facts, { ...createServices(settings, seams, endsAt), mayUpdate });
    console.log(`the report on GitHub: ${done}`);
    await log.write({ ...about, event: "finished", detail: `the report on GitHub: ${done}` });
  } catch (error) {
    const detail = `the report's issue on GitHub: ${(error as Error).message}`;
    console.error(`Not written: ${detail}`);
    await log.write({ ...about, event: "failed", detail }).catch(() => {});
  }
}

interface ApprovalsPlace {
  settings: Settings;
  stateFolder: string;
  seams: TestSeams;
  log: StepLog;
  /** A shift and a command can look at the same time, so each uses its own folder in the container. */
  folderName: "check-shift" | "check-command";
}

/** The solutions for what the crew could not solve. A look asks each service once and does not wait, because it is only a look. */
function createApprovalsFor({ settings, stateFolder, seams, log, folderName }: ApprovalsPlace): Approvals {
  const { clock = systemClock } = seams;
  const { git, github, remote, container } = createServices(settings, seams);
  return createApprovals({
    checkpoints: createFileCheckpointStore(stateFolder), choices: createChoices(stateFolder), stateFolder, testTimeLimitSeconds: settings.testTimeLimitSeconds,
    look: (base) => createLook({
      fetchBase: base === undefined ? () => remote.fetchBase() : async () => base,
      git, targetRepo: settings.targetRepo, github, container, folders: createContainerFolders(container, path.join(stateFolder, "archives")), folderName,
      sonar: createSonarClient({ projectKey: settings.sonarProjectKey, token: readSonarToken(), clock }), now: () => clock.now(),
    }),
    now: () => clock.now(), log,
  });
}

/** Brings the marks of all reports up to date. Returns what went wrong, which never stops anything. */
async function refreshMarks(approvals: Approvals, runsFolder: string): Promise<string | undefined> {
  const about = "the newest state of the reports";
  try {
    const { checkedAt, triedAt } = await approvals.refresh(await findSeenPulls({ runsFolder }));
    return checkedAt === triedAt ? undefined : `${about}: GitHub did not answer everything, so the last known answers are used`;
  } catch (error) {
    return `${about}: ${(error as Error).message}`;
  }
}

export interface ShiftCommandOptions {
  settings: Settings;
  settingsFile: string;
  stateFolder: string;
  /** Every shift gets its own folder in here. */
  runsFolder: string;
  until: Date;
  seams?: TestSeams;
  /** Works only on the solutions that a person approved for now, and tells here why one of them was not started. */
  onlyApproved?: { waiting: Map<string, Waiting> };
}

/** Both scouts, the foreman and the queue of jobs, until the end time, then the pull request recheck and the report. */
export async function runNightShift(options: ShiftCommandOptions): Promise<ShiftReport> {
  const { settings, settingsFile, stateFolder, runsFolder, until, seams = {}, onlyApproved } = options;
  const { clock = systemClock, claudeArguments: leadingArguments = [] } = seams;
  const { claudeExecutable, scoutModel, timeLimitSeconds, waitSeconds, sonarProjectKey, maxShiftUsd } = settings;
  const startedAt = clock.now();
  const shift = await openShift({ stateFolder, runsFolder, until, now: startedAt, ...(onlyApproved === undefined ? {} : { only: "approved" }) });
  const watch = createShiftWatch(createFileStepLog(shift.folder, () => clock.now()), shift.earlier, () => clock.now());
  const { log } = watch;
  // The approve command says in simple words what happened, so the lines for a developer stay in the log.
  const say = (line: string): void => (onlyApproved === undefined ? console.log(line) : undefined);
  const whyCapped = (): string | undefined => whyCappedAt(watch.spent(), watch.assumedUsd(), maxShiftUsd);
  const beforeAsking = (): void => {
    const why = whyCapped();
    if (why !== undefined) {
      throw new CapReached(why);
    }
  };
  const checkpoints = createFileCheckpointStore(stateFolder);
  const hasFinished = async (jobId: string) => finalStateOf((await checkpoints.load(jobId))?.checkpoint ?? null) !== undefined;
  const queue = createFileQueue({ file: path.join(stateFolder, queueFileOf(shift.record)), hasFinished, clock });
  const approvals = createApprovalsFor({ settings, stateFolder, seams, log, folderName: "check-shift" });
  // An answer that is given while the shift runs is for the next one.
  const limits: PlanLimits = onlyApproved === undefined ? { before: startedAt } : { onlyNow: true };
  const toldWaiting = new Set<string>();
  const planApproved = async (base: string | undefined): Promise<ApprovedPlan> => {
    const plan = await approvals.plan(base, limits);
    for (const { key, job, why } of plan.waiting) {
      onlyApproved?.waiting.set(key, why);
      const detail = `the approved solution for job ${job.id} is not started: ${why}`;
      if (!toldWaiting.has(detail)) {
        toldWaiting.add(detail);
        await log.write({ jobId: "approvals", step: "approvals", attempt: 1, event: "approved", detail, data: { key, why } });
      }
    }
    return plan;
  };
  const ports = createPorts({ settings, settingsFile, stateFolder, log, seams, queue, endsAt: until });
  // The scouts, the foreman and the reporter share the scout's model.
  const agent = (id: string, name: string, instructions: string, endsAt = until, limitSeconds = timeLimitSeconds) => {
    const provider = createClaudeProvider({
      executable: claudeExecutable, leadingArguments, model: scoutModel, timeLimitSeconds: limitSeconds, now: () => clock.now(),
    });
    return createAgent({ id, name, instructions, provider, log, waitSeconds, clock, endsAt, beforeAsking });
  };
  const debtScout = rememberAnswers(agent("debt-scout", "Debt scout", SCOUT_INSTRUCTIONS), clock);
  const dependencyScout = rememberAnswers(agent("dependency-scout", "Dependency scout", DEPENDENCY_SCOUT_INSTRUCTIONS), clock, withoutAges);
  const foreman = rememberAnswers(agent("foreman", "Foreman", FOREMAN_INSTRUCTIONS), clock);
  const { git, container, github, remote, patiently } = createServices(settings, seams, until);
  const withContainer = createContainerPatience({ container, clock, log, endsAt: until });
  const rebuilds = createRebuilds({
    checkpoints, github, place: settings, patiently, clock, log, file: path.join(stateFolder, "rebuilds.json"),
    contains: (commit, base) => containsCommit(git, settings.targetRepo, commit, base),
    groupSmallUpdates: settings.groupSmallUpdates,
    shift: shift.record.start,
    queuedJobs: async () => (await queue.entries()).map(({ job }) => job),
    approvals: { plan: planApproved, remake: approvals.remake },
  });
  const worktrees = createWorktrees({
    ...settings, recordsFolder: path.join(stateFolder, "worktrees"), fetchBase: () => patiently(() => remote.fetchBase()),
  });
  const flaky = createFlakyChecks({
    file: path.join(stateFolder, FLAKY_FILE),
    everySeconds: settings.flakyCheckSeconds,
    until,
    clock,
    log,
    fetchBase: () => patiently(() => remote.fetchBase()),
    withContainer,
    tests: createBaseTests({
      container,
      git,
      targetRepo: settings.targetRepo,
      projectFolder: settings.containerProjectFolder,
      commands: settings.testCommands,
      timeLimitSeconds: settings.testTimeLimitSeconds,
      installTimeLimitSeconds: settings.installTimeLimitSeconds,
      temporaryFolder: path.join(stateFolder, "archives"),
    }),
  });
  const sonar = createSonarClient({ projectKey: sonarProjectKey, token: readSonarToken(), clock });
  const remember = rememberForAnHour(clock);
  const factsOptions = (base: Base): FactsOptions => ({
    container,
    folders: createContainerFolders(container, path.join(stateFolder, "archives")),
    git,
    targetRepo: settings.targetRepo,
    projectFolder: settings.containerProjectFolder,
    installTimeLimitSeconds: settings.installTimeLimitSeconds,
    base,
    remember,
    withContainer,
  });
  const scouts: ShiftScouts = {
    base: () => readBase(settings, seams, until),
    peekBase: () => remote.peekBase(),
    async debt(base) {
      const result = await scout({ sonar, base, ask: debtScout(base.commit), log });
      await writeScoutResult(path.join(stateFolder, "scouts", "debt"), result);
      return result;
    },
    async dependencies(base) {
      const result = await scoutDependencies({ ...factsOptions(base), ask: dependencyScout(), log, clock });
      await writeScoutResult(path.join(stateFolder, "scouts", "dependencies"), result, "deps-");
      return result;
    },
  };

  /** What cannot be read is logged as null, never guessed. */
  const countDebt = async (at: "start" | "end"): Promise<void> => {
    if (at === "start" && shift.earlier.some(({ event, data }) => event === "numbers" && data?.["at"] === "start")) {
      return;
    }
    const problems: string[] = [];
    const orNull = async <T>(read: () => Promise<T>): Promise<T | null> => {
      try {
        return await read();
      } catch (error) {
        problems.push((error as Error).message);
        return null;
      }
    };
    const base = await orNull(() => readBase(settings, seams));
    const openIssues = await orNull(async () => (await sonar.openIssues()).length);
    const vulnerablePackages = base === null ? null : await orNull(() => countVulnerable(factsOptions(base)));
    const data = { at, base: base?.commit ?? null, openIssues, vulnerablePackages };
    await log.write({ jobId: "shift", step: "shift", attempt: 1, event: "numbers", data, ...(problems.length === 0 ? {} : { detail: problems.join("\n") }) });
  };

  const beat = async (): Promise<void> => {
    const entries = await queue.entries();
    const done = entries.filter(({ status, updatedAt }) => status === "finished" && updatedAt >= shift.record.start).length;
    const queued = entries.filter(({ status }) => status === "queued").length;
    const detail = `now: ${watch.doing()}; ${done} jobs done, ${queued} queued; the models cost ${describeSpent(watch.spent())}`;
    say(`${clock.now().toISOString()} heartbeat ${detail}`);
    await log.write({ jobId: "shift", step: "shift", attempt: 1, event: "heartbeat", detail, data: { done, queued, spent: watch.spent() } });
  };

  const failed = (detail: string) => log.write({ jobId: "shift", step: "shift", attempt: 1, event: "failed", detail });
  const place = { settings, stateFolder, runsFolder, git, now: () => clock.now() };
  const refresh = async (): Promise<void> => {
    const problem = await refreshMarks(approvals, runsFolder);
    if (problem !== undefined) {
      await log.write({ jobId: "approvals", step: "approvals", attempt: 1, event: "failed", detail: problem });
    }
  };
  /** The pages of the earlier shifts say from now on that they are old. */
  const writeFirstPages = async (): Promise<void> => {
    try {
      await forgetParagraph(shift.folder);
      await refresh();
      showProblems(await writeReport(place));
    } catch (error) {
      await failed(`the report: ${(error as Error).message}`);
    }
  };
  /** Written before the reporter is asked and again after it, so that a crash in between leaves a full report. */
  const report = async (whyNoReporter: string | undefined): Promise<void> => {
    await forgetParagraph(shift.folder);
    await refresh();
    say(`the report is in ${(await writeReport(place)).file}`);
    const reporter = agent("reporter", "Reporter", REPORTER_INSTRUCTIONS, clock.now(), Math.min(timeLimitSeconds, REPORTER_LIMIT_SECONDS));
    await askReporter({ ...place, log, ask: reporter, whyNot: whyNoReporter ?? whyCapped() });
    const written = await writeReport(place);
    showProblems(written);
    if (settings.reportIssue) {
      // A shift that stopped early may go on later, and then its own issue gets the new text.
      await reportAsIssue(written, { settings, seams, log, mayUpdate: true });
    }
  };
  /** A report that cannot be written must not hide how the shift ended. */
  const reportSafely = async (whyNoReporter?: string): Promise<void> => {
    try {
      await report(whyNoReporter);
    } catch (error) {
      await failed(`the report: ${(error as Error).message}`);
      console.error(`The report could not be written: ${(error as Error).message}`);
    }
  };

  const stopHeartbeat = startHeartbeat(beat, seams.timer);
  try {
    const result = await runShift({
      until,
      clock,
      log,
      scouts,
      foreman: (jobs) => orderJobs(jobs, foreman(), log),
      queue,
      rebuilds,
      tidy: () => removeOldWorktrees({ worktrees, checkpoints, github, place: settings, patiently, log }),
      flaky,
      runJob: (job) => runJob(job, { ports, checkpoints, log }),
      recheck: async () => saveRecheck(shift.folder, clock.now(), await runBabysit({ settings, stateFolder, seams, say })),
      idleWaitSeconds: settings.idleWaitSeconds,
      whyCapped,
      countDebt,
      goneMs: shift.goneMs,
      onStart: writeFirstPages,
      confirmApproved: async (job) => {
        const found = await approvals.confirm(job, limits);
        if (typeof found === "string" && job.approved !== undefined) {
          onlyApproved?.waiting.set(job.approved.key, found);
        }
        return found;
      },
      ...(onlyApproved === undefined ? {} : { onlyApproved: async (tried: ReadonlySet<string>) => (await planApproved(undefined)).jobs.find(({ id }) => !tried.has(id)) }),
      say,
    });
    await finishShift(stateFolder, shift.record, clock.now());
    await reportSafely();
    return result;
  } catch (error) {
    // The shift stays unfinished, so the same end time continues it with the same spending.
    await failed(`the shift stopped: ${(error as Error).message}`);
    await reportSafely("the shift was stopped by a problem");
    throw error;
  } finally {
    await stopHeartbeat();
  }
}

async function shiftCommand(args: readonly string[], root: string, seams: TestSeams): Promise<number> {
  const [settingsFile, flag, time] = args;
  if (settingsFile === undefined || flag !== "--until" || time === undefined || args.length !== 3) {
    throw new SetupError(USAGE);
  }
  const settings = await loadSettings(settingsFile);
  const clock = seams.clock ?? systemClock;
  const until = parseUntil(time, clock.now());
  const stateFolder = path.join(root, "state");
  return withLockedState(stateFolder, seams, async () => {
    // Checked once. Later the shift waits for a container that is away, and any other problem stops it in the same way.
    await checkServices(settings, createServices(settings, seams));
    await runNightShift({ settings, settingsFile, stateFolder, runsFolder: path.join(root, "runs"), until, seams });
    return 0;
  });
}

/** A finished shift may have died before it opened its issue. The lock keeps a shift that is just doing so apart. */
async function openMissingIssue(written: WrittenReport, settings: Settings, stateFolder: string, seams: TestSeams): Promise<void> {
  const log = createFileStepLog(path.dirname(written.file), () => (seams.clock ?? systemClock).now());
  try {
    await withLockedState(stateFolder, seams, () => reportAsIssue(written, { settings, seams, log, mayUpdate: false }));
  } catch (error) {
    if (!(error instanceof SetupError)) {
      throw error;
    }
    console.log("No issue was looked for on GitHub, because another NightShift run is at work.");
  }
}

async function placeFor(settingsFile: string | undefined, root: string, { clock = systemClock }: TestSeams) {
  if (settingsFile === undefined) {
    throw new SetupError(USAGE);
  }
  const settings = await loadSettings(settingsFile);
  return {
    settings, stateFolder: path.join(root, "state"), runsFolder: path.join(root, "runs"), git: createGit(settings.gitExecutable), now: () => clock.now(),
  };
}

/** Writes the latest shift's report again from the files on disk. It asks no model, and GitHub only for a missing issue. */
async function reportCommand([settingsFile]: readonly string[], root: string, seams: TestSeams): Promise<number> {
  const place = await placeFor(settingsFile, root, seams);
  const written = await writeReport(place);
  console.log(written.file);
  showProblems(written);
  if (place.settings.reportIssue && written.facts.record.finished) {
    await openMissingIssue(written, place.settings, place.stateFolder, seams);
  }
  return 0;
}

type CommandPlace = Awaited<ReturnType<typeof placeFor>>;

/** Asks GitHub and SonarQube what is solved by now, then writes all pages again. It asks no model. */
async function writeAllPages(place: CommandPlace, seams: TestSeams, log: StepLog) {
  const approvals = createApprovalsFor({ ...place, seams, log, folderName: "check-command" });
  const problem = await refreshMarks(approvals, place.runsFolder);
  if (problem !== undefined) {
    console.error(`Not everything could be checked again. ${problem}`);
  }
  const written = await writeDashboard(place);
  showProblems(written);
  return written;
}

async function dashboardCommand([settingsFile]: readonly string[], root: string, seams: TestSeams): Promise<number> {
  const place = await placeFor(settingsFile, root, seams);
  const written = await writeAllPages(place, seams, createFileStepLog(place.runsFolder));
  console.log(written.index);
  return written.problems.length === 0 ? 0 : 1;
}

const WAITING_WORDS: Record<Waiting, string> = {
  solved: ALREADY_SOLVED,
  "not known": "It was not started, because it could not be checked whether the problem is still there. Your choice is kept for the next shift.",
  "pull request": "It was not started, because someone else has a new pull request for the same package. Run the approve command again to decide.",
  changed: "It was not started, because the project has changed and this solution does not fit any more. Run the approve command again.",
};

/** What became of each solution that was started, in simple words. */
async function tellResults(chosen: readonly { key: string; jobId: string }[], waiting: ReadonlyMap<string, Waiting>, { stateFolder, settings }: CommandPlace): Promise<Told[]> {
  const records = await createFileCheckpointStore(stateFolder).list();
  return chosen.map(({ key, jobId }) => {
    const used = records.findLast(({ job }) => job.approved?.key === key);
    const job = used?.job ?? records.find((record) => record.job.id === jobId)?.job;
    const title = job === undefined ? "One piece of work" : nameJob(job);
    const state = used === undefined ? undefined : finalStateOf(used.checkpoint);
    if (state === undefined) {
      const why = waiting.get(key);
      const unused = why === undefined ? "It was not started. Your choice is kept for the next shift." : WAITING_WORDS[why];
      return { title, text: used === undefined ? unused : "It is not finished yet. The next shift goes on with it." };
    }
    if (state.prNumber === null) {
      return { title, text: `It did not work, because of this: ${tellProblem(state)}` };
    }
    const pull = `pull request ${state.prNumber}: https://github.com/${settings.githubRepo}/pull/${state.prNumber}`;
    return { title, text: whyNotGood(state) === undefined ? `Solved once you merge ${pull}` : `There is a pull request, but not every check passed. Look at its card in the report before you merge ${pull}` };
  });
}

/** What was not used stays approved, but for the next shift. */
async function keepForNextShift(stateFolder: string): Promise<void> {
  const choices = createChoices(stateFolder);
  for (const choice of (await choices.read()).choices.filter((one) => one.choice === "now")) {
    await choices.save({ ...choice, choice: "next" });
  }
}

/**
 * A shift of its own that works only on these approved solutions. They become "now" only once this run holds the state, so it
 * never touches those of another run. After a crash, the next call goes on with the same shift.
 */
export async function startApproved(keys: readonly string[], place: CommandPlace, settingsFile: string, seams: TestSeams): Promise<Started> {
  const { settings, stateFolder, runsFolder } = place;
  const now = (seams.clock ?? systemClock).now();
  let lock;
  try {
    lock = await (seams.lockState ?? lockState)(stateFolder);
  } catch (error) {
    if (!(error instanceof SetupError)) {
      throw error;
    }
    return "shift runs";
  }
  try {
    const saved = await readShift(stateFolder);
    const isOpen = saved !== undefined && !saved.finished && Date.parse(saved.end) > now.getTime();
    if (isOpen && saved.only === undefined) {
      return "night cut off";
    }
    // After a crash, a job that was at work goes on too.
    const atWork = (isOpen ? await createFileCheckpointStore(stateFolder).list() : [])
      .filter(({ job, checkpoint }) => job.approved !== undefined && finalStateOf(checkpoint) === undefined)
      .map(({ job }) => ({ key: job.approved!.key, jobId: job.id }));
    const choices = createChoices(stateFolder);
    for (const choice of (await choices.read()).choices.filter(({ key, choice: answer }) => answer === "next" && keys.includes(key))) {
      await choices.save({ ...choice, choice: "now" });
    }
    const forNow = (await choices.read()).choices.filter(({ choice }) => choice === "now");
    const chosen = [...atWork, ...forNow.filter(({ key }) => !atWork.some((one) => one.key === key))];
    const waiting = new Map<string, Waiting>();
    try {
      await checkServices(settings, createServices(settings, seams));
      const until = isOpen ? new Date(saved.end) : new Date(now.getTime() + LONGEST_APPROVED_MS);
      await runNightShift({ settings, settingsFile, stateFolder, runsFolder, until, seams, onlyApproved: { waiting } });
    } finally {
      await keepForNextShift(stateFolder);
    }
    return await tellResults(chosen, waiting, place);
  } finally {
    await lock.release();
  }
}

/** Whether another run holds the state now. It is only a look: the lock is given back at once, so that a shift can start while a person thinks. */
async function isShiftRunning(stateFolder: string, seams: TestSeams): Promise<boolean> {
  try {
    await (await (seams.lockState ?? lockState)(stateFolder)).release();
    return false;
  } catch (error) {
    if (error instanceof SetupError) {
      return true;
    }
    throw error;
  }
}

/** Asks a person about each solution. It asks no model, and it changes nothing on GitHub before a start that the person confirmed. */
async function approveCommand([settingsFile]: readonly string[], root: string, seams: TestSeams): Promise<number> {
  const place = await placeFor(settingsFile, root, seams);
  const { stateFolder } = place;
  const terminal = seams.terminal ?? createTerminal();
  assertTerminal(terminal);
  const { clock = systemClock } = seams;
  const log = createFileStepLog(place.runsFolder, () => clock.now());
  const say = (line: string): void => console.log(line);
  const isRunning = await isShiftRunning(stateFolder, seams);
  const start = (keys: readonly string[]) => startApproved(keys, place, settingsFile!, seams);
  const saved = await readShift(stateFolder);
  if (!isRunning && saved?.only !== undefined && !saved.finished && Date.parse(saved.end) > clock.now().getTime()) {
    say("The work that you started before was cut off, so it goes on first.");
    const told = await start([]);
    if (typeof told !== "string") {
      told.forEach(({ title, text }) => say(`${title}: ${text}`));
    }
  }
  const approvals = createApprovalsFor({ ...place, seams, log, folderName: "check-command" });
  try {
    await runApprove({ approvals, terminal, isShiftRunning: isRunning, start, say });
  } finally {
    // Also after a start that failed, because the answers before it are saved.
    await writeAllPages(place, seams, log);
  }
  return 0;
}

const COMMANDS = new Map([
  ["scout", scoutCommand], ["babysit", babysitCommand], ["shift", shiftCommand], ["report", reportCommand], ["dashboard", dashboardCommand],
  ["approve", approveCommand],
]);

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
