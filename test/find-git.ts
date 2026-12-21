import { statSync } from "node:fs";
import path from "node:path";

function findGit(): string {
  const name = process.platform === "win32" ? "git.exe" : "git";
  const folders = (process.env["PATH"] ?? "").split(path.delimiter).filter((folder) => path.isAbsolute(folder));
  const found = folders
    .map((folder) => path.join(folder, name))
    .find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
  if (found === undefined) {
    throw new Error("The tests need git on the PATH.");
  }
  return found;
}

/** The full path of git, looked up once for all tests. */
export const GIT = findGit();
