/* A person's wish that the shift ends once its current job is done. The shift looks at it between two jobs. */
import { rm } from "node:fs/promises";
import path from "node:path";
import { readText, writeFileAtomic } from "./atomic-file.ts";

const fileIn = (stateFolder: string): string => path.join(stateFolder, "stop-wish.json");

/** `shift` is the start time of the shift that it is about, so that it never stops a later one. */
export const saveWish = (stateFolder: string, shift: string, now: Date): Promise<void> =>
  writeFileAtomic(fileIn(stateFolder), `${JSON.stringify({ version: 1, shift, at: now.toISOString() }, null, 2)}\n`);

export async function hasWish(stateFolder: string, shift: string): Promise<boolean> {
  try {
    const { version, shift: wished } = (JSON.parse((await readText(fileIn(stateFolder))) ?? "{}") ?? {}) as Record<string, unknown>;
    return version === 1 && wished === shift;
  } catch {
    return false;
  }
}

export const forgetWish = (stateFolder: string): Promise<void> => rm(fileIn(stateFolder), { force: true });
