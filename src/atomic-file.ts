import { mkdir, open, rename } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const RENAME_TRIES = 6;
/** On Windows a virus scanner or indexer can briefly hold the target file open. */
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

type Rename = (from: string, to: string) => Promise<void>;

function isBusy(error: unknown): boolean {
  return error instanceof Error && "code" in error && BUSY_CODES.has(String(error.code));
}

export async function renameWithRetry(from: string, to: string, move: Rename = rename): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await move(from, to);
    } catch (error) {
      if (attempt >= RENAME_TRIES || !isBusy(error)) {
        throw error;
      }
      await delay(10 * 2 ** attempt);
    }
  }
}

async function writeAndFlush(file: string, contents: string): Promise<void> {
  const handle = await open(file, "w");
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Replaces `file` in one move, so a crash leaves either the old contents or the new ones, never half. */
export async function writeFileAtomic(file: string, contents: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  await writeAndFlush(temporary, contents);
  await renameWithRetry(temporary, file);
}
