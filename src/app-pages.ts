/* The pages of the app, in pieces that can be brought up to date one by one. Everything on them comes from one state. */
import { questionsIn, stillToDo } from "./not-solved.ts";
import { ago, blockOf, buttons, details, html, link, linkToAppShift, NOTHING, type Block, type ButtonPlan, type Html } from "./html.ts";
import type { Activity, AppState, Running, ShiftInList } from "./app-state.ts";
import type { SolveResult } from "./app-result.ts";
import type { KnownCard } from "./approvals.ts";
import { localClock, spokenClock, spokenTime } from "./local-time.ts";
import { duration } from "./log-story.ts";
import { describeChange, headline, pullsIn, recommendation } from "./sentences.ts";
import { writeShiftPieces } from "./shift-page.ts";
import { activityOf } from "./shift-watch.ts";
import { isTechnical, simplify, type Place } from "./simple-words.ts";
import { describeSpent } from "./spending.ts";
import type { LoggedEntry, StepLogEntry } from "./step-log.ts";
import type { Paragraph } from "./report.ts";
import { count, plainLine } from "./text.ts";

/** What the app itself knows beside the files: its last look at GitHub and what it does at this moment. */
export interface AppNow {
  now: Date;
  /** Undefined if the last look at GitHub went well. */
  lookProblem: string | undefined;
  isLooking: boolean;
  /** Buttons whose work is not done yet, by the action and its id. */
  busy: ReadonlySet<string>;
  /** Why the repository cannot be changed now, or undefined if it can. The part that changes it may be missing. */
  setup?: { whyNot: string | undefined };
}

const DAY_MS = 24 * 60 * 60_000;
const MOST_LINES = 200;
const MOST_PULLS = 10;

export const AUTO_MERGE_ON = "On: NightShift merges safe changes itself after every check has passed. Everything else waits for you.";
export const AUTO_MERGE_OFF = "Off: every change waits for you.";
const SETTINGS_FIRST = "The settings need a person first. The reason is at the top of this page.";
export const SHIFT_RUNS = "A shift is running, so nothing can start now. Press Next shift to save your answer for the next one.";

/** Why no shift can start now. */
export function whyNoStart({ activity, place }: Pick<AppState, "activity" | "place">): string | undefined {
  if (place === undefined) {
    return SETTINGS_FIRST;
  }
  const reasons: Record<Activity["is"], string | undefined> = {
    idle: undefined, running: "A shift is running already.", starting: "A shift is starting.", "starts again": "The last shift starts again by itself. Stop it first.",
    busy: "Another NightShift command is at work. Wait until it has ended.",
  };
  return reasons[activity.is];
}

/** An own sentence that may name a pull request at its end, which becomes a button instead of an address. */
function writeOutcome(text: string): Html {
  const start = text.indexOf(": https://github.com/");
  const number = /\/pull\/(\d{1,9})$/.exec(text)?.[1];
  return start === -1 || number === undefined
    ? html`<p><strong>${text}</strong></p>`
    : html`<p><strong>${text.slice(0, start)}.</strong></p><p>${link(text.slice(start + 2), `Open pull request ${number}`, "button")}</p>`;
}

const SOLVE_WORDS: [string, string][] = [
  ["Run the approve command again to decide.", "Decide again below."], ["Run the approve command again.", "Decide again if it is still offered."],
];
const inApp = (text: string): string => SOLVE_WORDS.reduce((words, [from, to]) => words.replace(from, () => to), text);

/** What became of a "Solve now", on the same card. */
function writeProgress({ text }: SolveResult, activity: Activity): Html {
  if (text !== null) {
    return writeOutcome(inApp(text));
  }
  if (activity.is === "running" && activity.shift.record.only === "approved") {
    return html`<p><strong>NightShift is working on this now.</strong> ${activity.shift.doing}</p>`;
  }
  return activity.is === "starting" || activity.is === "starts again"
    ? html`<p><strong>NightShift is starting with this.</strong></p>`
    : html`<p><strong>This was cut off before it was finished.</strong> The next shift goes on with it.</p>`;
}

/** The four answers. Each is off with a reason while it cannot be used. */
export function answerButtons({ key, advice }: Pick<KnownCard, "key" | "advice">, state: AppState, { busy }: AppNow): Html {
  const isBusy = busy.has(`answer ${key}`) ? "Your answer is being saved." : undefined;
  const start = isBusy ?? (state.activity.is === "running" ? SHIFT_RUNS : whyNoStart(state));
  const plan = (label: string, choice: string, whyNot = isBusy): ButtonPlan => ({ label, action: "answer", values: { id: key, choice }, whyNot });
  return html`${advice === "approved" ? html`<p>You said yes. It is made in the next shift. You can still answer something else.</p>` : NOTHING}${
    buttons([plan("Solve now", "now", start), plan("Next shift", "next"), plan("Later", "later"), plan("No", "no")])}`;
}

function writeCard(card: KnownCard, state: AppState, app: AppNow): Html {
  const { key, title, problem, suggestion, risk, undone } = card;
  const result = state.results.solved[key];
  const isWorking = result?.text === null && state.activity.is !== "idle" && state.activity.is !== "busy";
  return html`<div class="card"><h3>${title}</h3>
<p>${undone === undefined ? "The problem: " : ""}${problem}</p>
<p>${undone === undefined ? "Suggested solution: " : ""}${suggestion}</p>
<p>What could go wrong: ${risk}</p>${undone === undefined ? NOTHING : html`<p>${link(undone, "See the change that was undone")}</p>`}
${result === undefined ? NOTHING : writeProgress(result, state.activity)}${isWorking ? NOTHING : answerButtons(card, state, app)}</div>`;
}

/** Results whose card is gone, because the problem is not open any more. */
const writeResult = (result: SolveResult, activity: Activity): Html => html`<div class="card"><h3>${result.title}</h3>${writeProgress(result, activity)}</div>`;

function writeChecked({ marks, settingsProblem }: AppState, { lookProblem, isLooking }: AppNow): Html {
  if (settingsProblem !== undefined) {
    return NOTHING;
  }
  const last = marks?.checkedAt;
  if (last === undefined || last === null) {
    return html`<p class="quiet">${lookProblem === undefined ? "NightShift is asking GitHub what is still open." : `Not up to date, because GitHub cannot be reached. ${lookProblem}`}</p>`;
  }
  return lookProblem === undefined
    ? html`<p class="quiet">Checked ${ago(last, spokenClock(last))}.${isLooking ? " Checking again now." : ""}</p>`
    : html`<p class="note">Not up to date, because GitHub cannot be reached. Last checked at ${spokenClock(last)}. ${lookProblem}</p>`;
}

function writeRunning({ record, doing, job, done, queued, spent, lastSign, isSilent, isEnding }: Running, { busy }: AppNow): Html {
  const isStopping = ["stop-after-job", "stop-now"].some((action) => busy.has(action)) ? "NightShift is stopping the shift." : undefined;
  return html`<p class="answer">${job === undefined ? "A shift is running" : `Working on job ${job.number}: ${job.what}`}</p>
${job === undefined ? NOTHING : html`<p>Since ${spokenClock(job.since)}.</p>`}<p>${doing}</p>
<p>${count(done, "job")} done, ${queued} waiting. The AI has cost ${describeSpent(spent)} so far.</p>
<p>${record.only === undefined ? `The shift started on ${spokenTime(record.start)} and ends on ${spokenTime(record.end)}.` : "This shift only works on what you wanted to have solved now, and then it ends by itself."}</p>
<p class="${isSilent ? "note" : "quiet"}">${isSilent ? "There has been no sign of life for more than 5 minutes. The computer may have slept, or one step takes very long. " : ""}Last sign of life ${ago(lastSign, spokenClock(lastSign))}.</p>
${isEnding ? html`<p><strong>It ends after this job, because you wanted that.</strong></p>` : NOTHING}${buttons([
    { label: "Stop after this job", action: "stop-after-job", whyNot: isStopping ?? (isEnding ? "It already ends after this job." : undefined) },
    { label: "Stop now", action: "stop-now", whyNot: isStopping },
  ])}`;
}

function writeNow(state: AppState, app: AppNow): Html {
  const { activity, results: { problem } } = state;
  const failed = problem === null || activity.is === "running" ? NOTHING : html`<div class="note"><p>The shift that you started on ${spokenTime(problem.at)} did not begin.</p>${tellTrouble(problem.text)}</div>`;
  switch (activity.is) {
    case "running":
      return writeRunning(activity.shift, app);
    case "starting":
      return html`<p class="answer">A shift is starting.</p><p>It works in a window of its own. This takes a moment.</p>`;
    case "starts again":
      return html`<p class="answer">The shift stopped and starts again by itself in a few minutes.</p>${buttons([{ label: "Stop it for good", action: "stop-now", whyNot: app.busy.has("stop-now") ? "NightShift is stopping the shift." : undefined }])}`;
    case "busy":
      return html`<p class="answer">Another NightShift command is at work.</p>${failed}`;
    default: {
      const whyNot = app.busy.has("start-shift") ? "The shift is being started." : whyNoStart(state);
      return html`<p class="answer">Nothing. No shift is running.</p>${failed}
<p><label for="until">End time of the next shift</label> <input type="time" id="until" value="06:00" required></p>
${buttons([{ label: "Start night shift", action: "start-shift", field: "until", whyNot }])}`;
    }
  }
}

/** What is wrong, in simple words, and the exact text folded away for whoever helps. */
export function tellTrouble(text: string): Html {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const points = lines.filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
  const told = [...new Set((points.length === 0 ? lines.slice(0, 1) : points).map((line) => {
    const words = simplify(line, "shift");
    // No sentence of the fixed list fits. Our own simple words may be shown as they are.
    const own = isTechnical(line) ? "Something in the settings or on this computer needs a person." : line;
    return words.includes("report.md") ? own : words;
  }))];
  return html`<p>${told.join(" ")}</p>${details("The exact reason, for whoever helps you", html`<pre>${lines.map((line) => plainLine(line, 500)).join("\n")}</pre>`)}`;
}

/** From the rules in the code, in simple words. */
const SAFE = [
  "The project's own tests passed with exactly this version of the change.",
  "A second AI looked for a reason to refuse it and found none.",
  "SonarQube's quality check and every other check on GitHub passed.",
  "It is a small step of a package, or a fix that an AI helper called small and safe. A big update of a package never counts.",
  "The new version of a package is at least 7 days old.",
  "The tests cover the changed files. For other projects than npm ones, the settings must name these files.",
  "It changes no test, no check and no protected file, and no file that is not text.",
  "It is not larger than the limits in the settings, if there are any.",
  "You did not ask for it yourself. A solution that you approved always waits for you.",
];

function writeMerging({ autoMerge, place }: AppState, { busy }: AppNow): Html {
  if (autoMerge === undefined) {
    return html`<h2>Merge safe changes by itself</h2><p>The state of this switch is not known, because the settings file cannot be read.</p>`;
  }
  const usable = place === undefined ? SETTINGS_FIRST : undefined;
  const whyNot = busy.has("auto-merge") ? "The switch is being changed." : usable;
  return html`<h2>Merge safe changes by itself: ${autoMerge ? "on" : "off"}</h2>
<p>${autoMerge ? AUTO_MERGE_ON : AUTO_MERGE_OFF}</p>
${buttons([{ label: autoMerge ? "Switch it off" : "Switch it on", action: "auto-merge", values: { value: autoMerge ? "off" : "on" }, whyNot }])}
<p class="quiet">It counts for work from now on. NightShift never merges the pull requests that already wait for you.</p>${
    details("Details", html`<p>A change counts as safe only if all of this is true:</p><ul>${SAFE.map((rule) => html`<li>${rule}</li>`)}</ul>`)}`;
}

function writeNewest({ shifts: [newest], marks }: AppState): Html {
  if (newest === undefined) {
    return html`<h2>The newest report</h2><p>There is no report yet. It is written during the first shift.</p>`;
  }
  const { folder, facts } = newest;
  return html`<h2>The newest report</h2>${facts === undefined
    ? html`<p>What happened in this shift is not known, because its files cannot be read.</p>`
    : html`<p>${linkToAppShift(folder, `Report of ${spokenTime(facts.record.start)}`)}</p><p>${headline(facts, questionsIn(facts, marks))}</p>`}`;
}

const writeOlder = (shifts: readonly ShiftInList[]): Html => (shifts.length === 0 ? NOTHING : html`<h2>Older reports</h2><ul>${shifts.map(({ folder, facts }) => html`<li>${
  linkToAppShift(folder, facts === undefined ? folder : spokenTime(facts.record.start))}${facts === undefined ? "" : `, ran for ${duration(facts.ranMs)}, ${count(facts.finished.length, "job")} done`}</li>`)}</ul>`);

/** The open pull requests of the newest report that still need the user, each with what to do. */
function pullBlocks({ shifts: [newest], marks }: AppState): Block[] {
  const facts = newest?.facts;
  if (facts === undefined) {
    return [];
  }
  const left = stillToDo(facts, marks);
  const pulls = (["ready", "look", "not yet", "close"] as const).flatMap((group) => pullsIn(left, group));
  const more = pulls.length - MOST_PULLS;
  return [
    ...pulls.slice(0, MOST_PULLS).map((pull) => blockOf(`pull-${pull.number}`, html`<div class="card"><h3>${describeChange(pull.job).what}</h3><p>${recommendation(pull)}</p><p>${link(pull.link, `Open pull request ${pull.number}`, "button")}</p></div>`)),
    ...(more > 0 ? [blockOf("pulls-more", html`<p>${count(more, "more pull request")} ${more === 1 ? "is" : "are"} in the newest report.</p>`)] : []),
  ];
}

function neededBlocks(state: AppState, app: AppNow): Block[] {
  const known = new Set(state.cards.map(({ key }) => key));
  const recent = Object.entries(state.results.solved).filter(([key, { at }]) => !known.has(key) && app.now.getTime() - Date.parse(at) < DAY_MS);
  const cards = [
    ...state.cards.map((card) => blockOf(`card-${card.key}`, writeCard(card, state, app))),
    ...recent.map(([key, result]) => blockOf(`card-${key}`, writeResult(result, state.activity))),
  ];
  const pulls = pullBlocks(state);
  return [blockOf("needs", html`<h2>What needs you</h2>${cards.length + pulls.length === 0 ? html`<p>Nothing needs you now.</p>` : NOTHING}`), ...cards, ...pulls];
}

const CLOSE = "A running shift goes on when you close NightShift, because it works on its own. When you open NightShift again, it finds that shift.";

export function startPage(state: AppState, app: AppNow): Block[] {
  const { settingsProblem, activity, place } = state;
  return [
    blockOf("title", html`<h1>NightShift</h1>${place === undefined ? NOTHING : html`<p class="quiet">It looks after ${link(`https://github.com/${place.settings.githubRepo}`, place.settings.githubRepo)}</p>`}`),
    blockOf("checked", writeChecked(state, app)),
    ...(settingsProblem === undefined ? [] : [blockOf("settings", html`<div class="note"><p>NightShift cannot work yet.</p>${tellTrouble(settingsProblem)}</div>`)]),
    blockOf("now", html`<h2>What NightShift is doing now</h2>${writeNow(state, app)}`),
    ...(activity.is === "running" ? [blockOf("log", html`<details id="log"><summary>Show the log</summary><ol id="lines" class="log" tabindex="0" aria-label="The newest lines of the log"></ol></details>`)] : []),
    blockOf("merging", writeMerging(state, app)),
    ...neededBlocks(state, app),
    blockOf("newest", writeNewest(state)),
    blockOf("older", writeOlder(state.shifts.slice(1))),
    ...(app.setup === undefined ? [] : [blockOf("repository", html`<h2>The repository</h2>${buttons([{ label: "Change repository", action: "open-setup", whyNot: app.setup.whyNot }])}`)]),
    blockOf("close", html`<h2>Close</h2><p>${CLOSE}</p>${buttons([{ label: "Close NightShift", action: "close-app" }])}`),
  ];
}

/** A report of any shift, with the newest answers and with buttons. */
export function shiftPage({ folder, facts }: ShiftInList, paragraph: Paragraph, state: AppState, app: AppNow): Block[] {
  const checked = blockOf("checked", writeChecked(state, app));
  if (facts === undefined) {
    return [checked, blockOf("head", html`<h1>${folder}</h1><p>What happened in this shift is not known, because its files cannot be read.</p>`)];
  }
  const newest = state.shifts[0]?.folder;
  const buttonsFor = (about: { jobId: string } | { key: string }): Html => {
    const card = state.cards.find((one) => ("key" in about ? one.key === about.key : one.jobIds.includes(about.jobId)));
    const result = card === undefined ? undefined : state.results.solved[card.key];
    return card === undefined ? NOTHING : html`${result === undefined ? NOTHING : writeProgress(result, state.activity)}${answerButtons(card, state, app)}`;
  };
  const pieces = writeShiftPieces(facts, paragraph, { marks: state.marks, newest: newest === folder ? undefined : newest, app: { buttonsFor } });
  return [checked, ...pieces.map(([id, body]) => blockOf(id, body))];
}

const EVENT_WORDS: Partial<Record<StepLogEntry["event"], string>> = { started: "Started", finished: "Finished", failed: "Did not work", unfinished: "Not finished" };
const PLACES: Partial<Record<StepLogEntry["step"], Place>> = { fix: "change", tests: "tests", skeptic: "review", push: "push", babysit: "checks", merge: "pull request", scout: "scout", "dependency-scout": "scout" };

/** One line of the log for someone who does not program, or undefined for a line that only a developer needs. */
export function tellLine(entry: LoggedEntry, nameOf: (jobId: string) => string | undefined): string | undefined {
  const { event, detail = "", jobId, step } = entry;
  switch (event) {
    case "heartbeat":
      return detail;
    case "setting":
    case "project":
      return detail;
    case "paused":
      return `A wait began. ${simplify(detail, "pause")}`;
    case "resumed":
      return "The wait is over.";
    case "waiting":
      return "There is nothing to do now, so NightShift waits for new work.";
    case "cap":
      return "The spending limit is reached, so no new work starts.";
    case "restarted":
      return "The shift was started again after it had stopped.";
    case "timeout":
      return "The tests took too long and were stopped.";
    case "guard":
      return detail.startsWith("a person stopped") ? "A person stopped the shift." : undefined;
    default: {
      const word = EVENT_WORDS[event];
      if (word === undefined || (jobId === "shift" && detail.startsWith("job ")) || step === "claim" || step === "log") {
        return undefined;
      }
      const isBad = event === "failed" || detail.startsWith("rejected: ") || detail.startsWith("needs a person: ");
      return `${isBad ? EVENT_WORDS.failed! : word}: ${activityOf(entry, nameOf)}.${isBad ? ` ${simplify(detail, PLACES[step] ?? "job")}` : ""}`;
    }
  }
}

/** The newest lines after the given place in the log, as text. The page shows them as text too, never as HTML. */
export function linesAfter(entries: readonly LoggedEntry[], after: number, nameOf: (jobId: string) => string | undefined): { last: number; lines: string[] } {
  const from = after > entries.length ? 0 : after;
  const lines = entries.slice(from).flatMap((entry) => {
    const text = tellLine(entry, nameOf);
    return text === undefined ? [] : [`${localClock(entry.time)}  ${plainLine(text, 600)}`];
  });
  return { last: entries.length, lines: lines.slice(-MOST_LINES) };
}
