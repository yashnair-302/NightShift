/* Finds the programs that NightShift needs on this computer. It only looks for files and starts nothing. */
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** Each program by the setting that holds its full path. */
export const PROGRAMS = {
  gitExecutable: { file: "git.exe", name: "Git" },
  ghExecutable: { file: "gh.exe", name: "the GitHub CLI" },
  dockerExecutable: { file: "docker.exe", name: "Docker" },
  tirionExecutable: { file: "tirion.exe", name: "Tirion" },
  claudeExecutable: { file: "claude.exe", name: "Claude Code" },
} as const;

export type ProgramSetting = keyof typeof PROGRAMS;
/** npm puts only a script for Claude Code on the PATH, and the program itself below that folder. */
const CLAUDE_BELOW = ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"];

/** Where the installers put them, for a PATH that was set before. */
function usualPlaces(setting: ProgramSetting, env: NodeJS.ProcessEnv): string[] {
  const [programs, local] = [env["ProgramFiles"] ?? String.raw`C:\Program Files`, env["LOCALAPPDATA"] ?? path.win32.join(homedir(), "AppData", "Local")];
  const places: Record<ProgramSetting, string[][]> = {
    gitExecutable: [[programs, "Git", "cmd"], [local, "Programs", "Git", "cmd"]],
    ghExecutable: [[programs, "GitHub CLI"]],
    dockerExecutable: [[programs, "Docker", "Docker", "resources", "bin"], [local, "Programs", "DockerDesktop", "resources", "bin"]],
    tirionExecutable: [],
    claudeExecutable: [[homedir(), ".local", "bin"]],
  };
  return places[setting].map((parts) => path.win32.join(...parts));
}

const isFile = async (file: string): Promise<boolean> => (await stat(file).catch(() => undefined))?.isFile() === true;

/** The full path of a program, or undefined if it is not found. */
export async function findProgram(setting: ProgramSetting, env: NodeJS.ProcessEnv = process.env, isThere: (file: string) => Promise<boolean> = isFile): Promise<string | undefined> {
  const listed = (Object.entries(env).find(([name]) => name.toLowerCase() === "path")?.[1] ?? "").split(";").map((folder) => folder.trim().replaceAll('"', ""));
  // A folder without its full path would mean another place for each program that is started.
  const folders = [...listed, ...usualPlaces(setting, env)].filter((folder) => path.win32.isAbsolute(folder) && /^[a-z]:/i.test(folder));
  for (const folder of folders) {
    const files = [path.win32.join(folder, PROGRAMS[setting].file), ...(setting === "claudeExecutable" ? [path.win32.join(folder, ...CLAUDE_BELOW)] : [])];
    for (const file of files) {
      if (await isThere(file)) {
        return file;
      }
    }
  }
  return undefined;
}
