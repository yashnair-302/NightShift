import path from "node:path";
import { createShellSubagentProfile, LocalSandbox, SubagentSupervisor } from "@future-agi/omega-core";
import type { TirionRun } from "./outcome.ts";
import { endRun } from "./process-guard.ts";

/**
 * Every variable of ours that Tirion may see; `fixedVariables` adds the ones we set ourselves. Omega adds only
 * PATH, HOME, temp folders and its own OMEGA_ markers.
 */
export const PASSED_VARIABLES = [
  "TIRION_HOME", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "PATHEXT",
  "COMSPEC", "PROGRAMFILES", "PROGRAMDATA",
];

const DEFAULT_GRACE_MS = 30_000;

export interface TirionOptions {
  executable: string;
  /** Arguments that go before Tirion's own; tests use this to run a script instead. */
  leadingArguments?: readonly string[];
  model: string;
  effort: string;
  timeLimitSeconds: number;
  /** How long Tirion may overrun its own time limit before we stop it. */
  graceMs?: number;
}

export interface TirionTask {
  worktreePath: string;
  text: string;
  /** Unique to this run. It is part of the command line, which is how a leftover process is recognised. */
  runId: string;
}

export type RunTirion = (task: TirionTask) => Promise<TirionRun>;

function argumentsFor(options: TirionOptions, { worktreePath, runId }: TirionTask): string[] {
  return [
    ...(options.leadingArguments ?? []),
    "--prompt", `Complete the task given on stdin. (NightShift run ${runId})`,
    "--cd", worktreePath,
    "--access", "workspace",
    "--prompt-permission-mode", "fail-on-ask",
    // Refused at once, so that wanting a shell does not end the run as asking for one would.
    "--deny-tool", "shell",
    "--timeout", String(options.timeLimitSeconds),
    "--format", "result-json",
    "--build-base-model", options.model,
    "--reasoning-effort", options.effort,
  ];
}

function fixedVariables(): Record<string, string> {
  const { TIRION_HOME: home, LOCALAPPDATA: appData } = process.env;
  return {
    // The --build-provider-profile option accepts only saved profiles, not this built-in one.
    TIRION_BUILD_PROVIDER_PROFILE: "claude_code",
    // Tirion cannot start without its home folder, and usually nobody has set the variable.
    ...(home === undefined && appData !== undefined ? { TIRION_HOME: path.join(appData, "Tirion") } : {}),
  };
}

/** Runs Tirion once through Omega and reports how it ended. It throws only if the run itself broke down. */
export function createTirionRunner(options: TirionOptions): RunTirion {
  return async (task) => {
    const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    const limitMs = options.timeLimitSeconds * 1_000;
    const lastResortMs = limitMs + 2 * graceMs + 60_000;
    const supervisor = new SubagentSupervisor();
    let timedOut = false;
    let stopping: Promise<void> | undefined;
    // Omega's own time limit stops only the first process on Windows; this one takes its children along.
    const timer = setTimeout(() => {
      timedOut = true;
      stopping = endRun(task.runId);
      stopping.catch(() => {});
    }, limitMs + graceMs);
    try {
      const session = await supervisor.start({
        task: task.text,
        stdin: task.text,
        timeoutMs: lastResortMs,
        profile: createShellSubagentProfile({
          id: "tirion-fixer",
          name: "Tirion fixer",
          runtime: "code-agent",
          command: options.executable,
          args: argumentsFor(options, task),
        }),
        sandbox: new LocalSandbox({
          mode: "local",
          root: task.worktreePath,
          inheritEnv: false,
          secretEnv: PASSED_VARIABLES,
          env: fixedVariables(),
          timeoutMs: lastResortMs,
        }),
      });
      const { result, error } = await supervisor.wait(session.id);
      await stopping;
      if (result === undefined) {
        throw new Error(`Omega could not run Tirion: ${error ?? "no reason given"}`);
      }
      const { exitCode, stdout, stderr, durationMs } = result;
      return { exitCode, stdout, stderr, durationMs, timedOut: timedOut || result.timedOut };
    } finally {
      clearTimeout(timer);
      supervisor.dispose();
    }
  };
}
