import path from "node:path";
import { expect, test } from "vitest";
import { systemFolder } from "../src/scheduled-task.ts";
import { createProcesses } from "../src/shift-process.ts";

test.each([
  [String.raw`C:\nodejs\node.exe`, String.raw`D:\NightShift`, String.raw`"C:\nodejs\node.exe" "main.js" "resume" "D:\NightShift"`],
  [String.raw`C:\Program Files\nodejs\node.exe`, `${String.raw`D:\Night Shift`}\\`, String.raw`"C:\Program Files\nodejs\node.exe" "main.js" "resume" "D:\Night Shift\\"`],
])("a new window gets the program, the arguments and the folder: %s", async (node, folder, line) => {
  const asked: { script: string; variables: Record<string, string> }[] = [];
  const processes = createProcesses(true, async (script, variables) => {
    asked.push({ script, variables });
    return "";
  });
  await processes.start({ node, args: ["main.js", "resume", folder], folder });
  expect(asked).toHaveLength(1);
  expect(asked[0]!.variables).toEqual({
    NIGHTSHIFT_PROGRAM: path.win32.join(systemFolder(), "conhost.exe"), NIGHTSHIFT_ARGUMENTS: line, NIGHTSHIFT_FOLDER: folder,
  });
  // What to start travels only in the variables, never in the text of the script.
  expect(asked[0]!.script).toContain("$plan.UseShellExecute = $true");
  expect(asked[0]!.script).not.toContain("node.exe");
});

test("a window that cannot be opened is a problem", async () => {
  const processes = createProcesses(true, async (_script, _variables, problem) => {
    throw new Error(`${problem}: no`);
  });
  await expect(processes.start({ node: "node", args: [], folder: "." })).rejects.toThrow("The window could not be opened: no");
});
