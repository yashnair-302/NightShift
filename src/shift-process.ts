/* The process of a shift: how to recognise it, stop it and start a new one. It works on Windows only, as the guard does. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import type { ProcessMark } from "./guard-record.ts";
import { askWindows, stopScript, type AskWindows } from "./process-guard.ts";
import { quoteArgument, systemFolder } from "./scheduled-task.ts";

export interface StartPlan {
  node: string;
  args: readonly string[];
  folder: string;
}

export interface ShiftProcesses {
  /** Whether any process has this id now. It costs nothing, so it is asked first. */
  exists(id: number): boolean;
  /** What tells this process from every other one, or undefined if none with this id runs. */
  describe(id: number): Promise<ProcessMark | undefined>;
  /** Stops the process and those it started, but only if its id, start time and command line all fit. Returns whether it was there. */
  stop(mark: ProcessMark): Promise<boolean>;
  /** Starts node in a window of its own. The new process lives on when this one ends. */
  start(plan: StartPlan): Promise<void>;
}

/** The answer comes as base64, because the console would garble letters such as ä or न. */
const DESCRIBE_SCRIPT = `
$ErrorActionPreference = 'Stop'
trap { [Console]::Error.Write($_.Exception.Message); exit 1 }
$found = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$env:NIGHTSHIFT_PROCESS)
if ($found -and $found.CommandLine) {
  $facts = @{ startedAt = $found.CreationDate.ToUniversalTime().ToString('o'); command = $found.CommandLine } | ConvertTo-Json -Compress
  [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($facts)))
}
`;

const STOP_SCRIPT = stopScript(`$found = @($all | Where-Object {
  $_.ProcessId -eq [int]$env:NIGHTSHIFT_PROCESS -and $_.CommandLine -ceq $env:NIGHTSHIFT_COMMAND -and
  $_.CreationDate.ToUniversalTime().ToString('o') -ceq $env:NIGHTSHIFT_STARTED
})`);

/**
 * Opens a window as a double click does. conhost.exe ends at once if it is started without a console and without open streams, which
 * is how node starts a process that is to live on. The new process does not get the three variables.
 */
const START_SCRIPT = `
$ErrorActionPreference = 'Stop'
trap { [Console]::Error.Write($_.Exception.Message); exit 1 }
$plan = New-Object Diagnostics.ProcessStartInfo
$plan.FileName = $env:NIGHTSHIFT_PROGRAM
$plan.Arguments = $env:NIGHTSHIFT_ARGUMENTS
$plan.WorkingDirectory = $env:NIGHTSHIFT_FOLDER
$plan.UseShellExecute = $true
Remove-Item Env:NIGHTSHIFT_PROGRAM, Env:NIGHTSHIFT_ARGUMENTS, Env:NIGHTSHIFT_FOLDER
[void][Diagnostics.Process]::Start($plan)
`;

function hasProcess(id: number): boolean {
  try {
    process.kill(id, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export const isSameProcess = (one: ProcessMark, other: ProcessMark | undefined): boolean =>
  other !== undefined && one.id === other.id && one.startedAt === other.startedAt && one.command === other.command;

/** `opensWindow` is false only in tests, which must not open one. */
export function createProcesses(opensWindow = true, ask: AskWindows = askWindows): ShiftProcesses {
  return {
    exists: hasProcess,
    async describe(id) {
      const answer = (await ask(DESCRIBE_SCRIPT, { NIGHTSHIFT_PROCESS: String(id) })).trim();
      if (answer === "") {
        return undefined;
      }
      const { startedAt, command } = JSON.parse(Buffer.from(answer, "base64").toString("utf8")) as Omit<ProcessMark, "id">;
      return { id, startedAt, command };
    },
    async stop({ id, startedAt, command }) {
      const variables = { NIGHTSHIFT_PROCESS: String(id), NIGHTSHIFT_STARTED: startedAt, NIGHTSHIFT_COMMAND: command };
      return (await ask(STOP_SCRIPT, variables)).trim() !== "0";
    },
    async start({ node, args, folder }) {
      if (opensWindow) {
        // conhost.exe opens the window. Started like this, neither it nor the shift ends with the guard's own run.
        await ask(START_SCRIPT, {
          NIGHTSHIFT_PROGRAM: path.win32.join(systemFolder(), "conhost.exe"),
          NIGHTSHIFT_ARGUMENTS: [node, ...args].map(quoteArgument).join(" "),
          NIGHTSHIFT_FOLDER: folder,
        }, "The window could not be opened");
        return;
      }
      const child = spawn(node, args, { cwd: folder, detached: true, stdio: "ignore", windowsHide: true });
      await once(child, "spawn");
      child.unref();
    },
  };
}
