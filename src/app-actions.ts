/*
 * The fixed list of what a button can do. A request names one of these actions with an id from the current list, a choice or an end time,
 * and nothing else. Each action looks again at how things are before it does anything.
 */
import path from "node:path";
import { KEY, saveProblem, saveSolved } from "./app-result.ts";
import { AUTO_MERGE_OFF, AUTO_MERGE_ON, whyNoStart } from "./app-pages.ts";
import type { AppPlace, AppState, StateReader } from "./app-state.ts";
import type { Approvals, OpenSolution } from "./approvals.ts";
import { changeAutoMerge, NotWritten } from "./auto-merge.ts";
import { spokenTime } from "./local-time.ts";
import { ALREADY_SOLVED } from "./not-solved.ts";
import type { TestSeams } from "./services.ts";
import { SetupError } from "./setup-error.ts";
import type { ShiftProcesses } from "./shift-process.ts";
import { parseUntil } from "./shift.ts";
import { nameJob } from "./simple-words.ts";
import { createFileStepLog } from "./step-log.ts";
import { stopShift, tellStop } from "./stop.ts";
import { saveWish } from "./stop-wish.ts";
import { count } from "./text.ts";

export type Values = Readonly<Record<string, string>>;

export type Reply =
  /** What happened, in one or two simple sentences. */
  | { said: string }
  /** A question that needs a yes first. A yes sends the same action with these values. */
  | { ask: string; values: Values }
  /** Another page of the app. */
  | { go: "/" | "/setup" };

/** The request itself is wrong, so nothing was looked at. */
export class Refused extends Error {
  override name = "Refused";
}

export interface AppActions {
  /** Runs an action, or refuses one that is not on the list. The same one never runs twice at a time. */
  perform(action: string, values: Values): Promise<Reply>;
  busy: ReadonlySet<string>;
}

export interface ActionOptions {
  root: string;
  settingsFile: string;
  /** The program and the script that start a shift. */
  node: string;
  script: string;
  reader: StateReader;
  approvals: (place: AppPlace) => Pick<Approvals, "list" | "save">;
  processes: Pick<ShiftProcesses, "start">;
  seams?: TestSeams;
  now: () => Date;
  /** A shift was started and has not shown itself yet. */
  onStart: () => void;
  /** Something changed that GitHub or SonarQube may know more about. */
  onChange: () => void;
  onClose: () => void;
  /** Actions that another part of the app adds, with the names of the values that each takes. */
  more?: Readonly<Record<string, ActionPlan>>;
}

export interface ActionPlan {
  takes: readonly string[];
  run: (values: Values) => Promise<Reply>;
}

const DAY_MS = 24 * 60 * 60_000;
const LONGEST_SHIFT_DAYS = 7;
const LONGEST_VALUE = 200;
const CHOICES = ["now", "next", "later", "no"] as const;
const CHOICE_SAID = {
  next: "Your yes is saved. It is made in the next shift.", later: "It is left for later, and nothing is made without your yes.", no: "Your no is saved, so it is not made.",
};
export const SAVED_FOR_NEXT = "A shift is running. This is saved for the next one.";

export function createActions(options: ActionOptions): AppActions {
  const { root, settingsFile, node, script, reader, approvals, processes, seams = {}, now, onStart, onChange, onClose, more = {} } = options;
  const [stateFolder, runsFolder] = [path.join(root, "state"), path.join(root, "runs")];
  const busy = new Set<string>();

  const look = (): Promise<AppState> => {
    reader.forget();
    return reader.read();
  };

  const start = async (...args: string[]): Promise<void> => {
    onStart();
    await processes.start({ node, args: [script, ...args], folder: root });
  };

  const startShift = async ({ value = "", confirmed }: Values): Promise<Reply> => {
    const whyNot = whyNoStart(await look());
    if (whyNot !== undefined) {
      return { said: whyNot };
    }
    let until: Date;
    try {
      until = parseUntil(value, now());
    } catch (error) {
      if (!(error instanceof SetupError)) {
        throw error;
      }
      throw new Refused("The end time must be a time that is still to come, such as 06:00.", { cause: error });
    }
    if (until.getTime() - now().getTime() > LONGEST_SHIFT_DAYS * DAY_MS) {
      throw new Refused(`The end time must be within the next ${LONGEST_SHIFT_DAYS} days.`);
    }
    if (confirmed !== "yes") {
      return { ask: `Start the night shift now? It works until ${spokenTime(until.toISOString())}.`, values: { value: until.toISOString(), confirmed: "yes" } };
    }
    await saveProblem(stateFolder, null);
    await start("app-shift", settingsFile, until.toISOString());
    return { said: `The shift is starting. It works until ${spokenTime(until.toISOString())}.` };
  };

  /** Ends the shift now, in the same way as the stop command. */
  const stop = async (): Promise<Reply> => {
    const { place } = await reader.read();
    const result = await stopShift({ stateFolder, runsFolder, settings: place?.settings, seams });
    if (result.is === "stopped") {
      return { said: `${result.wasRunning ? "The shift was stopped." : "The shift does not start again."} What was not finished is kept. A new shift goes on with it first.` };
    }
    return { said: result.is === "nothing" ? tellStop(result)[0]! : "NightShift is at work, but it is not known in which window, so nothing was stopped. Close that window yourself." };
  };

  const stopAfterJob = async (): Promise<Reply> => {
    const { activity } = await look();
    if (activity.is !== "running") {
      return activity.is === "starts again" ? stop() : { said: "No shift is running, so there is nothing to stop." };
    }
    if (activity.shift.isWaiting) {
      return stop();
    }
    await saveWish(stateFolder, activity.shift.record.start, now());
    return { said: "The shift ends after this job. Everything that is done is kept." };
  };

  const stopNow = async ({ confirmed }: Values): Promise<Reply> => {
    if (confirmed !== "yes") {
      return { ask: "Stop the shift now? The job at work is cut off. A new shift goes on with it from its last saved step.", values: { confirmed: "yes" } };
    }
    return stop();
  };

  const solveNow = async (open: OpenSolution, place: AppPlace): Promise<Reply> => {
    const [title, at] = [open.undone?.title ?? nameJob(open.state.job), now().toISOString()];
    // Until it really starts, this is only a yes for the next shift.
    await approvals(place).save(open, "next", open.pulls);
    await saveSolved(stateFolder, open.key, { title, text: null, at });
    try {
      await start("app-solve", settingsFile, open.key);
    } catch (error) {
      await saveSolved(stateFolder, open.key, { title, text: "It could not be started. Your yes is kept for the next shift.", at });
      throw error;
    }
    return { said: "NightShift starts with it now. The card shows how it goes." };
  };

  const answer = async ({ id = "", choice = "", confirmed }: Values): Promise<Reply> => {
    if (!KEY.test(id) || !CHOICES.includes(choice as (typeof CHOICES)[number])) {
      throw new Refused("This answer is not one that the page can give.");
    }
    const state = await look();
    if (!state.cards.some(({ key }) => key === id)) {
      throw new Refused("This question is not on the current list.");
    }
    if (state.place === undefined) {
      return { said: whyNoStart(state)! };
    }
    // Asks GitHub and SonarQube now, because someone may have solved it a moment ago.
    const open = (await approvals(state.place).list()).open.find(({ key }) => key === id);
    onChange();
    if (open === undefined) {
      return { said: ALREADY_SOLVED };
    }
    if (choice === "later" || choice === "no") {
      await approvals(state.place).save(open, choice);
      return { said: CHOICE_SAID[choice] };
    }
    const others = open.pulls.length === 0 ? "" : `${count(open.pulls.length, "pull request")} by someone else (${open.pulls.join(", ")}) already ${open.pulls.length === 1 ? "changes" : "change"} the same package. `;
    const isRunning = (await look()).activity.is === "running";
    if (choice === "now" && !isRunning) {
      const whyNot = whyNoStart(await reader.read());
      if (whyNot !== undefined) {
        return { said: whyNot };
      }
      return confirmed === "yes" ? solveNow(open, state.place) : { ask: `${others}Start now?`, values: { id, choice, confirmed: "yes" } };
    }
    if (others !== "" && confirmed !== "yes") {
      return { ask: `${others}Go on anyway?`, values: { id, choice, confirmed: "yes" } };
    }
    await approvals(state.place).save(open, "next", open.pulls);
    return { said: choice === "now" ? SAVED_FOR_NEXT : CHOICE_SAID.next };
  };

  const autoMerge = async ({ value, confirmed }: Values): Promise<Reply> => {
    if (value !== "on" && value !== "off") {
      throw new Refused("The switch is either on or off.");
    }
    const { autoMerge: isOn, place, activity } = await look();
    const wanted = value === "on";
    if (isOn === wanted) {
      return { said: `It is already ${value}.` };
    }
    if (place === undefined || isOn === undefined) {
      return { said: "The settings file cannot be used now, so nothing was changed." };
    }
    if (wanted && confirmed !== "yes") {
      return { ask: `NightShift will then change the main code of ${place.settings.githubRepo} without asking you each time. Switch it on?`, values: { value, confirmed: "yes" } };
    }
    try {
      await changeAutoMerge({ file: settingsFile, value: wanted, seen: isOn, stateFolder, now: now() });
    } catch (error) {
      if (error instanceof NotWritten) {
        return { said: error.message };
      }
      throw error;
    }
    if (activity.is !== "running") {
      return { said: wanted ? AUTO_MERGE_ON : AUTO_MERGE_OFF };
    }
    const { folder } = activity.shift.record;
    await createFileStepLog(path.join(runsFolder, folder), now).write({
      jobId: "shift", step: "shift", attempt: 1, event: "setting", detail: `A person switched ${value} that NightShift merges safe changes by itself.`, data: { autoMerge: wanted },
    });
    const merge = (await reader.log(folder)).findLast(({ step }) => step === "merge");
    const isMerging = !wanted && merge?.event === "started";
    return { said: `${wanted ? AUTO_MERGE_ON : AUTO_MERGE_OFF}${isMerging ? " One merge is happening at this very moment and may still be finished." : ""}` };
  };

  const plans: Record<string, ActionPlan> = {
    "start-shift": { takes: ["value", "confirmed"], run: startShift },
    "stop-after-job": { takes: [], run: stopAfterJob },
    "stop-now": { takes: ["confirmed"], run: stopNow },
    answer: { takes: ["id", "choice", "confirmed"], run: answer },
    "auto-merge": { takes: ["value", "confirmed"], run: autoMerge },
    "close-app": {
      takes: [],
      async run() {
        const { activity } = await reader.read();
        onClose();
        return { said: `NightShift is closed. ${activity.is === "running" ? "The shift goes on by itself. " : ""}To open it again, double-click NightShift.` };
      },
    },
    ...more,
  };

  return {
    busy,
    async perform(action, values) {
      const plan = Object.hasOwn(plans, action) ? plans[action] : undefined;
      if (plan === undefined) {
        throw new Refused("There is no such button.");
      }
      if (Object.entries(values).some(([name, value]) => !plan.takes.includes(name) || typeof value !== "string" || value.length > LONGEST_VALUE)) {
        throw new Refused("This button does not take that.");
      }
      const name = action === "answer" ? `answer ${values["id"]}` : action;
      // Two different buttons can also start the same thing, so only one of those that start or stop anything works at a time.
      if (busy.has(name) || (action !== "answer" && [...busy].some((one) => !one.startsWith("answer ")))) {
        return { said: "NightShift is still busy with the last button." };
      }
      busy.add(name);
      try {
        return await plan.run(values);
      } finally {
        busy.delete(name);
        reader.forget();
      }
    },
  };
}
