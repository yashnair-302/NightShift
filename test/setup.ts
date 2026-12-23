/* For every test file: nothing may reach a real scheduled task, or look for, stop or start the process of a real shift. */
import { vi } from "vitest";

vi.mock("../src/system.ts", () => {
  const refuse = (what: string) => () => {
    throw new Error(`A test tried to ${what}. Give it a stand-in from fake-guard.ts.`);
  };
  return {
    systemTasks: { create: refuse("create a real scheduled task"), remove: refuse("remove a real scheduled task") },
    systemProcesses: {
      exists: refuse("look for a real process"), describe: refuse("look for a real process"), stop: refuse("stop a real process"), start: refuse("start a real shift"),
    },
  };
});
