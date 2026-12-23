/* Stand-ins for the scheduled tasks and the processes. Used by tests and by the processes they start, so nothing here may import Vitest. */
import type { GuardSeams } from "../src/guard.ts";
import type { ProcessMark } from "../src/guard-record.ts";
import type { StartPlan } from "../src/shift-process.ts";

export const LONG_AGO_MS = 30 * 24 * 60 * 60_000;

/** Each process that runs, by its id. A test removes one to end it. */
export function fakeGuard(changes: { cannotCreate?: string; cannotRemove?: string } = {}) {
  const tasks = new Map<string, string>();
  const running = new Map<number, ProcessMark>();
  const started: StartPlan[] = [];
  const stopped: number[] = [];
  const own = { id: process.pid, startedAt: "2026-12-21T17:59:59.0000000Z", command: "node main.js shift" };
  running.set(own.id, own);
  const seams = {
    platform: "win32",
    uptimeMs: () => LONG_AGO_MS,
    onInterrupt: () => () => {},
    exit: () => {},
    tasks: {
      create: async (name, xml) => {
        if (changes.cannotCreate !== undefined) {
          throw new Error(changes.cannotCreate);
        }
        tasks.set(name, xml);
      },
      remove: async (name) => {
        if (changes.cannotRemove !== undefined) {
          throw new Error(changes.cannotRemove);
        }
        tasks.delete(name);
      },
    },
    processes: {
      exists: (id) => running.has(id),
      describe: async (id) => running.get(id),
      stop: async ({ id, startedAt, command }) => {
        const found = running.get(id);
        const fits = found?.startedAt === startedAt && found.command === command;
        if (fits) {
          running.delete(id);
          stopped.push(id);
        }
        return fits;
      },
      start: async (plan) => void started.push(plan),
    },
  } satisfies GuardSeams;
  return { seams, tasks, running, started, stopped, own };
}
