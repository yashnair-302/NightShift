import { readText, writeFileAtomic } from "./atomic-file.ts";
import type { BaseTests, CommandResult } from "./base-tests.ts";
import type { Clock } from "./clock.ts";
import { withoutWaiting, type WithContainer } from "./container-wait.ts";
import { SetupError } from "./setup-error.ts";
import { endsWork } from "./shift-over.ts";
import type { StepLog } from "./step-log.ts";

const MOST_COMMITS = 20;
const MOST_FAILURES = 3;
const MINUTE_MS = 60_000;
const LOGGED = { jobId: "flaky-tests", step: "flaky-tests", attempt: 1 } as const;

export const FLAKY_FILE = "flaky-tests.json";

/** How often one test command passed and failed on one commit, in every shift so far. */
export interface CommandCount {
  commit: string;
  command: string[];
  passed: number;
  failed: number;
  /** The latest failures, the oldest first. */
  failures: { time: string; text: string }[];
}

export interface FlakyState {
  version: 1;
  lastStartedAt: string | null;
  /** The commits that were checked last are at the end. */
  counts: CommandCount[];
}

const isText = (value: unknown): value is string => typeof value === "string";

function isCount(value: unknown): value is CommandCount {
  const { commit, command, passed, failed, failures } = (value ?? {}) as Record<string, unknown>;
  return isText(commit) && Array.isArray(command) && command.every(isText) && Number.isSafeInteger(passed) && Number.isSafeInteger(failed)
    && Array.isArray(failures) && failures.every((failure) => {
    const { time, text } = (failure ?? {}) as Record<string, unknown>;
    return isText(time) && isText(text);
  });
}

/** The saved counts. They are only statistics, so a file that cannot be used counts as an empty one. */
export async function readFlakyState(file: string): Promise<FlakyState> {
  const empty: FlakyState = { version: 1, lastStartedAt: null, counts: [] };
  const text = await readText(file);
  try {
    const { version, lastStartedAt, counts } = JSON.parse(text ?? "{}") as Partial<FlakyState>;
    const isTime = lastStartedAt === null || (isText(lastStartedAt) && !Number.isNaN(Date.parse(lastStartedAt)));
    return version === 1 && isTime && Array.isArray(counts) && counts.every(isCount) ? { version, lastStartedAt, counts } : empty;
  } catch {
    return empty;
  }
}

function addResult(counts: readonly CommandCount[], commit: string, { command, passed, failure }: CommandResult, time: string): CommandCount {
  const key = JSON.stringify(command);
  const known = counts.find((one) => one.commit === commit && JSON.stringify(one.command) === key);
  const failures = [...(known?.failures ?? []), ...(failure === null ? [] : [{ time, text: failure }])];
  return {
    commit,
    command: [...command],
    passed: (known?.passed ?? 0) + Number(passed),
    failed: (known?.failed ?? 0) + Number(!passed),
    failures: failures.slice(-MOST_FAILURES),
  };
}

/** Puts the commit's counts at the end, and forgets the commits that were checked the longest ago. */
function addResults(counts: readonly CommandCount[], commit: string, results: readonly CommandResult[], time: string): CommandCount[] {
  const updated = results.map((result) => addResult(counts, commit, result, time));
  const commands = new Set(updated.map(({ command }) => JSON.stringify(command)));
  const stays = counts.filter((one) => one.commit !== commit || !commands.has(JSON.stringify(one.command)));
  const all = [...stays.filter((one) => one.commit !== commit), ...stays.filter((one) => one.commit === commit), ...updated];
  const kept = new Set([...new Set(all.map((one) => one.commit))].slice(-MOST_COMMITS));
  return all.filter((one) => kept.has(one.commit));
}

export interface FlakyChecks {
  /** Logs whether the checks are on, so that the report can tell why there was none. */
  begin(): Promise<void>;
  /** Runs the tests of the base commit once, if a check is due and would end before the shift does. */
  runIfDue(): Promise<void>;
  /** When the next check may start, or undefined if none can in this shift. */
  nextAt(): Promise<Date | undefined>;
  /** Logs why no check runs although there is nothing else to do. */
  skip(why: string): Promise<void>;
}

export interface FlakyCheckOptions {
  /** Where the counts are kept, for every shift. */
  file: string;
  /** The shortest time between the starts of two checks; 0 switches them off. */
  everySeconds: number;
  /** The shift's end time. */
  until: Date;
  clock: Clock;
  tests: BaseTests;
  /** Fetches the base branch and returns its commit. */
  fetchBase: () => Promise<string>;
  log: StepLog;
  /** Waits for a container that is away. Without it, that is an error. */
  withContainer?: WithContainer;
}

/** Runs the same tests on the same commit again and again while there is nothing else to do. It asks no model. */
export function createFlakyChecks(options: FlakyCheckOptions): FlakyChecks {
  const { file, everySeconds, until, clock, tests, fetchBase, log, withContainer = withoutWaiting } = options;
  const isOff = everySeconds === 0;
  /** Also remembered here, so that a file that cannot be written does not make the checks start again and again. */
  let lastTriedAt = -Infinity;
  const said = new Set<string>();

  const say = async (why: string): Promise<void> => {
    if (!said.has(why)) {
      said.add(why);
      await log.write({ ...LOGGED, event: "flaky", detail: `no check: ${why}`, data: { why } });
    }
  };
  const fits = (start: Date): boolean => start.getTime() + tests.longestMs <= until.getTime();
  const skipLate = () => say(
    `when there was nothing else to do, too little time was left before the end of the shift, because one check can take up to ${Math.ceil(tests.longestMs / MINUTE_MS)} minutes`,
  );
  const dueAt = async (): Promise<Date> => {
    const { lastStartedAt } = await readFlakyState(file);
    const last = Math.max(lastStartedAt === null ? -Infinity : Date.parse(lastStartedAt), lastTriedAt);
    return new Date(Math.max(last + everySeconds * 1_000, clock.now().getTime()));
  };

  const check = async (): Promise<void> => {
    lastTriedAt = clock.now().getTime();
    // Saved first, so that a crash or a problem with the container does not make it start again at once.
    await writeState({ ...(await readFlakyState(file)), lastStartedAt: clock.now().toISOString() });
    const commit = await fetchBase();
    // The network may have taken its time.
    if (!fits(clock.now())) {
      await skipLate();
      return;
    }
    await log.write({ ...LOGGED, event: "started", detail: `the tests run again on base commit ${commit}` });
    const results = await withContainer(LOGGED, async () => {
      // The container may have been away for a while.
      if (!fits(clock.now())) {
        throw new Error("after a pause, too little time was left before the end of the shift");
      }
      return tests.run(commit);
    });
    const state = await readFlakyState(file);
    await writeState({ ...state, counts: addResults(state.counts, commit, results, clock.now().toISOString()) });
    const failed = results.filter(({ passed }) => !passed);
    await log.write({
      ...LOGGED, event: "flaky", detail: `${results.length - failed.length} of ${results.length} test commands passed on base commit ${commit}`,
      data: { commit, failed: failed.map(({ command }) => command) },
    });
  };
  const writeState = (state: FlakyState) => writeFileAtomic(file, `${JSON.stringify(state, null, 2)}\n`);

  return {
    skip: async (why) => (isOff ? undefined : say(why)),
    begin: () => (isOff
      ? say('the checks are switched off, because "flakyCheckSeconds" is 0')
      : log.write({ ...LOGGED, event: "flaky", detail: `a check may start every ${everySeconds} seconds when there is nothing else to do` })),
    async nextAt() {
      const start = await dueAt();
      return isOff || !fits(start) ? undefined : start;
    },
    async runIfDue() {
      if (isOff) {
        return;
      }
      try {
        const start = await dueAt();
        if (!fits(start)) {
          await skipLate();
        } else if (start > clock.now()) {
          await say(`the last check had started less than ${everySeconds} seconds before`);
        } else {
          await check();
        }
      } catch (error) {
        if (error instanceof SetupError) {
          throw error;
        }
        if (endsWork(error)) {
          await log.write({ ...LOGGED, event: "unfinished", detail: error.message });
          return;
        }
        // As in a job, this says nothing about the tests, so it is not counted.
        await log.write({ ...LOGGED, event: "failed", detail: `a check gave no result: ${(error as Error).message}` });
      }
    },
  };
}
