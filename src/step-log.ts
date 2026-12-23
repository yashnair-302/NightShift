import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import { whileBusy } from "./atomic-file.ts";
import type { JobState, StepName } from "./job.ts";
import { unlessMissing } from "./paths.ts";
import { createPublicText } from "./public-text.ts";
import { ShiftOver } from "./shift-over.ts";
import type { Step } from "./steps.ts";

export interface StepLogEntry {
  /** The scouts, the foreman and the shift run outside a job, so they use their own name as job id and step. */
  jobId: string;
  step: StepName | "scout" | "dependency-scout" | "foreman" | "queue" | "shift" | "reporter" | "rebuild" | "worktrees" | "flaky-tests" | "approvals";
  attempt: number;
  /**
   * `asked` comes before every run of a model. `tirion` and `changed` report a fixer run, `agent` an agent's answer,
   * `reviewed` the Skeptic's verdict; `paused` and `resumed` surround a wait. `unfinished` is a step that the end of
   * the shift stopped, which is not a failure. `rebuild` says what became of a conflicting or
   * outdated pull request, `split` of a group of updates that did not pass, and `flaky`
   * how a flaky test check went or why there was none. `timeout` means that a job's tests only ran out of time.
   * `approved` says what a person decided about a solution, and `used` which job an approval became. `guard` is news about
   * whether the shift starts again by itself. `project` names the languages and package tools that the shift found. `setting` is a
   * switch that a person used in the app.
   */
  event: "started" | "finished" | "failed" | "unfinished" | "asked" | "tirion" | "changed" | "npm" | "agent" | "reviewed"
    | "paused" | "resumed" | "waiting" | "changed-order" | "restarted" | "heartbeat" | "numbers" | "cap"
    | "rebuild" | "split" | "flaky" | "timeout" | "approved" | "used" | "guard" | "project" | "setting";
  detail?: string;
  data?: Record<string, unknown>;
}

export interface StepLog {
  write(entry: StepLogEntry): Promise<void>;
}

export const LOG_FILE = "steps.jsonl";

export type LoggedEntry = StepLogEntry & { time: string };

/** Whether a crash cut the last line of the file in half. */
async function endsInsideLine(file: string): Promise<boolean> {
  const handle = await unlessMissing(open(file, "r"));
  if (handle === undefined) {
    return false;
  }
  try {
    const { size } = await handle.stat();
    const last = Buffer.alloc(1);
    return size > 0 && (await handle.read(last, 0, 1, size - 1)).bytesRead === 1 && last.toString("latin1") !== "\n";
  } finally {
    await handle.close();
  }
}

type Append = (file: string, text: string) => Promise<void>;

/** Appends one JSON line per entry to `steps.jsonl` in `directory`. The log is public, so every line is cleaned first. */
export function createFileStepLog(
  directory: string, now: () => Date = () => new Date(), makePublic: (text: string) => string = createPublicText(),
  appendText: Append = (file, text) => appendFile(file, text, "utf8"),
): StepLog {
  const file = path.join(directory, LOG_FILE);
  // The heartbeat writes next to a job, so the lines wait for each other.
  let earlier: Promise<unknown> = Promise.resolve();
  const append = async (line: string): Promise<void> => {
    await mkdir(directory, { recursive: true });
    await whileBusy(async () => {
      const start = (await endsInsideLine(file)) ? "\n" : "";
      await appendText(file, `${start}${line}\n`);
    });
  };
  return {
    write(entry) {
      const line = makePublic(JSON.stringify({ time: now().toISOString(), ...entry }));
      const written = earlier.then(() => append(line));
      earlier = written.catch(() => {});
      return written;
    },
  };
}

function parseLine(line: string): LoggedEntry | undefined {
  try {
    const value = JSON.parse(line) as Partial<LoggedEntry> | null;
    const { time, jobId, step, event } = value ?? {};
    const isEntry = [time, jobId, step, event].every((field) => typeof field === "string") && !Number.isNaN(Date.parse(time!));
    return isEntry ? (value as LoggedEntry) : undefined;
  } catch {
    return undefined;
  }
}

/** Every whole entry of a log, oldest first. A line that a crash cut in half is left out, and no file is an empty log. */
export async function readLog(directory: string): Promise<LoggedEntry[]> {
  const text = (await unlessMissing(readFile(path.join(directory, LOG_FILE), "utf8"))) ?? "";
  return text.split("\n").flatMap((line) => parseLine(line) ?? []);
}

function detailOf(step: StepName, state: JobState): { detail?: string } {
  if (step === "log" && state.outcome !== null) {
    return { detail: state.outcome };
  }
  if ((step === "push" || step === "merge") && !state.passed) {
    return { detail: `needs a person: ${state.feedback}` };
  }
  const isCheck = step === "fix" || step === "tests" || step === "skeptic" || step === "babysit";
  return isCheck && !state.passed ? { detail: `rejected: ${state.feedback}` } : {};
}

/** Wraps a step so that its start and its end, or its failure, are logged. */
export function withStepLog(log: StepLog, step: StepName, run: Step): Step {
  return async (state) => {
    const entry = { jobId: state.job.id, step, attempt: state.attempt };
    await log.write({ ...entry, event: "started" });
    try {
      const next = await run(state);
      await log.write({ ...entry, event: "finished", ...detailOf(step, next) });
      return next;
    } catch (error) {
      await log.write(error instanceof ShiftOver
        ? { ...entry, event: "unfinished", detail: error.message }
        : { ...entry, event: "failed", detail: String(error) });
      throw error;
    }
  };
}
