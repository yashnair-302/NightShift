/* The scheduled task of Windows that runs the guard every minute. Nothing in here needs administrator rights. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { lastLines } from "./outcome.ts";
import { createProgram, type RunProgram } from "./program.ts";
import { lockName } from "./state-lock.ts";

const ANSWER_LIMIT_MS = 60_000;
/** The task ends this long after the end time of the shift, and Windows then deletes it. */
export const LIFE_AFTER_END_MS = 12 * 60 * 60_000;
const FIRST_CHECK_MS = 60_000;

export interface TaskAccess {
  /** Creates the task, or replaces the one with this name. It throws if Windows refuses. */
  create(name: string, xml: string): Promise<void>;
  /** Removes the task. One that is not there is fine. */
  remove(name: string): Promise<void>;
}

export interface TaskPlan {
  /** `DOMAIN\name` of the user who is signed in. */
  user: string;
  /** The system folder of Windows. */
  system: string;
  node: string;
  script: string;
  root: string;
  now: Date;
  end: Date;
}

/** The same name for the same state folder, as for the lock. */
export const taskName = (stateFolder: string): Promise<string> => lockName(stateFolder, "win32");

export const systemFolder = (): string => path.win32.join(process.env["SystemRoot"] ?? String.raw`C:\Windows`, "System32");

export function currentUser(): string {
  const { username } = userInfo();
  const domain = process.env["USERDOMAIN"];
  return domain === undefined || domain === "" ? username : `${domain}\\${username}`;
}

const SPECIAL = new Map([["&", "&amp;"], ["<", "&lt;"], [">", "&gt;"], ['"', "&quot;"], ["'", "&apos;"]]);

export function escapeXml(text: string): string {
  if (/\p{Cc}/u.test(text)) {
    throw new Error("a path holds a character that a scheduled task cannot hold");
  }
  return text.replaceAll(/[&<>"']/g, (character) => SPECIAL.get(character)!);
}

/** One argument as Windows programs read it: in quotes, with a backslash before each quote, and doubled backslashes before any quote. */
export function quoteArgument(text: string): string {
  let quoted = "";
  let slashes = 0;
  for (const character of text) {
    if (character === "\\") {
      slashes += 1;
      continue;
    }
    quoted += `${"\\".repeat(character === '"' ? slashes * 2 + 1 : slashes)}${character}`;
    slashes = 0;
  }
  return `"${quoted}${"\\".repeat(slashes * 2)}"`;
}

/** The Task Scheduler puts other text in the place of `%name%` and of `$(name)`. */
function assertPlain(text: string): string {
  const isReplaced = text.includes("$(") || text.split("%").length > 2;
  if (isReplaced) {
    throw new Error(`Windows would change this path in a scheduled task: ${text}`);
  }
  return text;
}

const timeOf = (time: number): string => `${new Date(time).toISOString().slice(0, 19)}Z`;

/** `conhost.exe --headless` runs node without a window, so nothing flashes every minute. */
export function taskXml({ user, system, node, script, root, now, end }: TaskPlan): string {
  const words = [node, script].map(assertPlain).map(quoteArgument);
  const options = ["--headless", ...words, "guard", quoteArgument(assertPlain(root))].join(" ");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Starts the NightShift shift again if it stopped before its end time.</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition>
        <Interval>PT1M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>${timeOf(now.getTime() + FIRST_CHECK_MS)}</StartBoundary>
      <EndBoundary>${timeOf(end.getTime() + LIFE_AFTER_END_MS)}</EndBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${escapeXml(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <WakeToRun>false</WakeToRun>
    <DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>
    <ExecutionTimeLimit>PT30M</ExecutionTimeLimit>
    <Priority>5</Priority>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(assertPlain(path.win32.join(system, "conhost.exe")))}</Command>
      <Arguments>${escapeXml(options)}</Arguments>
      <WorkingDirectory>${escapeXml(assertPlain(root))}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

/** The real tasks, through `schtasks.exe`. The program is given in tests. */
export function createTasks(schtasks: RunProgram = createProgram(path.win32.join(systemFolder(), "schtasks.exe"))): TaskAccess {
  const run = (args: string[]) => schtasks(args, { timeLimitMs: ANSWER_LIMIT_MS });
  const whyNot = ({ startProblem, timedOut, stderr, exitCode }: Awaited<ReturnType<typeof run>>): string =>
    startProblem ?? (timedOut ? "no answer in time" : lastLines(stderr) || `exit code ${exitCode}`);
  return {
    async create(name, xml) {
      const folder = await mkdtemp(path.join(tmpdir(), "nightshift-task-"));
      try {
        const file = path.join(folder, "task.xml");
        await writeFile(file, `\uFEFF${xml}`, "utf16le");
        const result = await run(["/Create", "/TN", name, "/XML", file, "/F"]);
        if (result.exitCode !== 0) {
          throw new Error(`Windows did not create the scheduled task: ${whyNot(result)}`);
        }
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
    async remove(name) {
      const result = await run(["/Delete", "/TN", name, "/F"]);
      // The words of schtasks depend on the language of Windows, so a second question tells whether the task is gone.
      if (result.exitCode !== 0 && (result.startProblem !== undefined || result.timedOut || (await run(["/Query", "/TN", name])).exitCode === 0)) {
        throw new Error(`Windows did not remove the scheduled task: ${whyNot(result)}`);
      }
    },
  };
}
