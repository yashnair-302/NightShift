import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { systemClock, type Clock } from "./clock.ts";
import { unlessMissing } from "./paths.ts";

const BUSY_LIMIT_MS = 10_000;
const FIRST_WAIT_MS = 20;
const LONGEST_WAIT_MS = 1_000;
/** On Windows a virus scanner or indexer can briefly hold a file open. */
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

type Rename = (from: string, to: string) => Promise<void>;

function isBusy(error: unknown): boolean {
  return error instanceof Error && "code" in error && BUSY_CODES.has(String(error.code));
}

/** Repeats work on a file that something else holds open, for about 10 seconds. Any other error is thrown at once. */
export async function whileBusy<T>(work: () => Promise<T>, clock: Clock = systemClock): Promise<T> {
  const end = clock.now().getTime() + BUSY_LIMIT_MS;
  for (let wait = FIRST_WAIT_MS; ; wait = Math.min(wait * 2, LONGEST_WAIT_MS)) {
    try {
      return await work();
    } catch (error) {
      const left = end - clock.now().getTime();
      if (left <= 0 || !isBusy(error)) {
        throw error;
      }
      await clock.sleep(Math.min(wait, left));
    }
  }
}

export const renameWithRetry = (from: string, to: string, move: Rename = rename, clock?: Clock): Promise<void> =>
  whileBusy(() => move(from, to), clock);

/** The text of a file, or undefined if there is none. */
export const readText = (file: string): Promise<string | undefined> => unlessMissing(whileBusy(() => readFile(file, "utf8")));

async function writeAndFlush(file: string, contents: string): Promise<void> {
  const handle = await open(file, "w");
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Replaces `file` in one move, so a crash leaves either the old contents or the new ones, never half. The temporary
 * file is this process's own, because `report` and `babysit` may write the same file while a shift runs.
 */
export async function writeFileAtomic(file: string, contents: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await whileBusy(() => writeAndFlush(temporary, contents));
    await renameWithRetry(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
