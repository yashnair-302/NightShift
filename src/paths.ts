import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function unlessMissing<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
}

/** Whether `child` is a path strictly below `parent`. */
export function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function isSamePath(one: string, other: string): boolean {
  return path.relative(one, other) === "";
}

/** The real location of a path that may not exist yet, with links in its existing part resolved. */
export async function realLocation(file: string): Promise<string> {
  const found = await unlessMissing(realpath(file));
  if (found !== undefined) {
    return found;
  }
  const parent = path.dirname(file);
  return parent === file ? file : path.join(await realLocation(parent), path.basename(file));
}

export async function exists(file: string): Promise<boolean> {
  return (await unlessMissing(lstat(file))) !== undefined;
}
