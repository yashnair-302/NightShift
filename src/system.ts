/* The only place where the real scheduled tasks and the real processes of shifts come from. The tests replace this whole file. */
import { createTasks } from "./scheduled-task.ts";
import { createProcesses } from "./shift-process.ts";

export const systemTasks = createTasks();
export const systemProcesses = createProcesses();
