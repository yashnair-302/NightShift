/* The approve command: it only asks a person and prints. What an answer does is decided in `approvals.ts`. */
import { createInterface } from "node:readline/promises";
import type { Approvals, Choice, OpenSolution } from "./approvals.ts";
import { ALREADY_SOLVED, askAgain, tellProblem, tellSolution } from "./not-solved.ts";
import { nameJob } from "./simple-words.ts";
import { SetupError } from "./setup-error.ts";
import { count } from "./text.ts";

/** Where a person answers. */
export interface Terminal {
  isInteractive: boolean;
  /** The answer, or undefined if the input ended, so that nobody will answer any more. */
  ask(question: string): Promise<string | undefined>;
}

export function createTerminal(input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stdout): Terminal {
  return {
    isInteractive: input.isTTY && output.isTTY,
    ask(question) {
      const reader = createInterface({ input, output });
      return new Promise((resolve, reject) => {
        // Also after Ctrl+C or the end of the input.
        reader.once("close", () => resolve(undefined));
        reader.question(question).then((answer) => {
          resolve(answer);
          reader.close();
        }, reject);
      });
    },
  };
}

/** What became of one solution that was started. */
export interface Told {
  /** The key of the answer. */
  key?: string;
  title: string;
  text: string;
}

/** `shift runs`: another run holds the state. `night cut off`: an unfinished shift must go on first. */
export type Started = "shift runs" | "night cut off" | Told[];

export interface ApproveOptions {
  approvals: Pick<Approvals, "list" | "save">;
  terminal: Terminal;
  /** Whether a shift works on the same state now. Then nothing can start. */
  isShiftRunning: boolean;
  /** Starts the solutions with these keys, and waits until all of them are done. If it cannot, they stay approved for the next shift. */
  start: (keys: readonly string[]) => Promise<Started>;
  say: (line: string) => void;
}

const ANSWERS = new Map<string, Choice>([["1", "now"], ["2", "next"], ["3", "later"], ["4", "no"]]);
const CHOICE_WORDS: Record<Choice, string> = { now: "now", next: "in the next shift", later: "decide later", no: "no" };
const KEPT = "Your choices are kept for the next shift.";

const isYes = (answer: string | undefined): boolean => ["yes", "y"].includes(answer?.trim().toLowerCase() ?? "");

/** One solution in simple words, as the reports tell it. */
function describe({ state, solution, isSure, chosen, installed, undone }: OpenSolution, place: number, total: number): string[] {
  const { suggestion, risk } = tellSolution(solution);
  const start = undone === undefined
    ? [`Solution ${place} of ${total}: ${nameJob(state.job)}`, `The problem: ${tellProblem(state, installed)}`, `Suggested solution: ${suggestion}`]
    : [`Question ${place} of ${total}: ${undone.title}`, askAgain(undone, undone.isSure), `What it changes: ${undone.what}`, `The change that was undone: ${undone.link}`];
  return [
    "",
    ...start,
    `What could go wrong: ${risk}`,
    ...(isSure ? [] : ["It could not be checked whether this problem is still there. The work starts only once that is known."]),
    ...(chosen === undefined ? [] : ["You approved this before, and it has not been used yet. Your answer now takes the place of that one."]),
  ];
}

/** Undefined at the end of the input. A pull request of someone else for the same package needs a yes of its own. */
async function askOne(open: OpenSolution, { terminal, say, isShiftRunning }: ApproveOptions): Promise<Choice | undefined> {
  say(`1 solve it ${isShiftRunning ? "in the next shift, because a shift is running now" : "now"}, 2 solve it in the next shift, 3 decide later, 4 no`);
  const answer = await terminal.ask("Your answer: ");
  if (answer === undefined) {
    return undefined;
  }
  const choice = ANSWERS.get(answer.trim());
  if (choice === undefined) {
    say("That was not 1, 2, 3 or 4, so it is left for later.");
    return "later";
  }
  if ((choice === "now" || choice === "next") && open.pulls.length > 0) {
    say(`${open.pulls.length === 1 ? "Pull request" : "Pull requests"} ${open.pulls.join(", ")} by someone else already ${open.pulls.length === 1 ? "changes" : "change"} the same package.`);
    if (!isYes(await terminal.ask("Go on anyway? yes / no: "))) {
      return "later";
    }
  }
  return choice;
}

function tellStarted(started: Started, say: (line: string) => void): void {
  if (started === "shift runs") {
    say(`A shift is running, so nothing starts now. ${KEPT}`);
  } else if (started === "night cut off") {
    say(`The last shift was cut off before its end, so it must go on first. Start it again with the same end time. ${KEPT}`);
  } else {
    say("");
    started.forEach(({ title, text }) => say(`${title}: ${text}`));
    say("The details are in the newest report.");
  }
}

/** Nobody but a person at a terminal can approve anything, so without one nothing is asked and nothing changes. */
export function assertTerminal({ isInteractive }: Terminal): void {
  if (!isInteractive) {
    throw new SetupError("The approve command needs a terminal in which a person can answer, so nothing was changed.");
  }
}

/** Goes through the open solutions one by one, saves each answer at once, and starts what is wanted now. */
export async function runApprove(options: ApproveOptions): Promise<void> {
  const { approvals, terminal, isShiftRunning, start, say } = options;
  say("Only changes on the base branch on GitHub count. Work that is only on your own computer cannot be seen from here.");
  if (isShiftRunning) {
    say("A shift is running now. You can still answer, but nothing starts before the next shift.");
  }
  const { open, solved, damaged } = await approvals.list();
  solved.forEach((job) => say(`${nameJob(job)}: ${ALREADY_SOLVED}`));
  if (damaged > 0) {
    say(`${count(damaged, "saved answer")} cannot be read and ${damaged === 1 ? "counts" : "count"} as none, so you are asked again.`);
  }
  if (open.length === 0) {
    say("There is no solution to decide about.");
    return;
  }
  say(`There ${open.length === 1 ? "is" : "are"} ${count(open.length, "solution")} to decide about.`);
  const chosen: { open: OpenSolution; choice: Choice }[] = [];
  for (const [index, one] of open.entries()) {
    describe(one, index + 1, open.length).forEach(say);
    const choice = await askOne(one, options);
    if (choice === undefined) {
      say("");
      say("The input ended, so the rest is left as it was.");
      break;
    }
    chosen.push({ open: one, choice });
    // Until it really starts, "now" is only a yes for the next shift.
    await approvals.save(one, choice === "now" ? "next" : choice, one.pulls);
  }
  say("");
  say("Your choices:");
  chosen.forEach(({ open: { state, undone }, choice }) => say(`- ${undone?.title ?? nameJob(state.job)}: ${isShiftRunning && choice === "now" ? CHOICE_WORDS.next : CHOICE_WORDS[choice]}`));
  const forNow = chosen.filter(({ choice }) => choice === "now");
  if (forNow.length === 0) {
    return;
  }
  if (isShiftRunning) {
    tellStarted("shift runs", say);
    return;
  }
  if (!isYes(await terminal.ask("Start now? yes / no: "))) {
    say(`Nothing starts now. ${KEPT}`);
    return;
  }
  say("NightShift starts now. This can take a long time, and it ends by itself after the last solution.");
  tellStarted(await start(forNow.map(({ open: { key } }) => key)), say);
}
