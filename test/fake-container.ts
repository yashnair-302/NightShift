import { ContainerAway, type Container, type ContainerCommand } from "../src/docker.ts";
import type { Git } from "../src/git.ts";
import type { ProgramRun } from "../src/program.ts";

const OK: ProgramRun = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
export const FAILED: Partial<ProgramRun> = { exitCode: 1, stderr: "it broke" };
export const TIMED_OUT: Partial<ProgramRun> = { exitCode: -1, timedOut: true };

export type Trouble = "stop" | "restart" | "hang";

/** A container in memory. `runs` says what each program gives, one entry for each call; after the last one it passes. */
export function fakeContainer(runs: Record<string, (Partial<ProgramRun> | Trouble)[]> = {}, installed = "lock") {
  const calls: string[] = [];
  const state = { isRunning: true, starts: 1, installed };
  let reached = () => {};
  /** Comes true once a program hangs, as if the crew's process died in that moment. */
  const hanging = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const nameOf = ({ command }: ContainerCommand): string => (command[0] === "sh" ? command[3]! : command[0]!);
  const container: Container = {
    async startedAt() {
      if (!state.isRunning) {
        throw new ContainerAway("The container is not running.", "Start it.");
      }
      return `start ${state.starts}`;
    },
    async exec(call) {
      const name = nameOf(call);
      calls.push(name);
      if (!state.isRunning) {
        return { ...OK, exitCode: 1, stderr: "the container is not running" };
      }
      const planned = runs[name]?.shift() ?? {};
      if (planned === "hang") {
        reached();
        return new Promise<ProgramRun>(() => {});
      }
      if (typeof planned === "string") {
        state.isRunning = planned !== "stop";
        state.starts += 1;
        return { ...OK, exitCode: 137 };
      }
      return { ...OK, ...(name === "cat" ? { stdout: state.installed } : {}), ...planned };
    },
  };
  return { container, calls, state, hanging, count: (name: string) => calls.filter((call) => call === name).length };
}

/** A repo whose every commit holds this lockfile, or none. */
export const gitWithLockfile = (lockfile: string | null): Git => async (args) => {
  if (args.includes("ls-tree")) {
    return ["a.txt", ...(lockfile === null ? [] : ["package-lock.json"])].map((file) => `100644 blob 1\t${file}\0`).join("");
  }
  return args.includes("cat-file") ? lockfile ?? "" : "";
};
