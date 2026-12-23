/* The one setting that a switch in the app changes. Every other byte of the settings file stays as it was. */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { whileBusy, writeFileAtomic } from "./atomic-file.ts";

const NAME = "autoMerge";
const HISTORY_FILE = "auto-merge.jsonl";

/** Says in simple words why nothing was written. */
export class NotWritten extends Error {
  override name = "NotWritten";
}

const isSpace = (character: string | undefined): boolean => character !== undefined && " \t\r\n".includes(character);

/** The end of the text in quotes that starts here. */
function endOfText(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length && text[index] !== '"') {
    index += text[index] === "\\" ? 2 : 1;
  }
  return index + 1;
}

function skipSpace(text: string, start: number): number {
  let index = start;
  while (isSpace(text[index])) {
    index += 1;
  }
  return index;
}

/** Where the values of a field of the outermost object start. The text must be good JSON. */
export function placesOf(text: string, name: string): number[] {
  const places: number[] = [];
  let depth = 0;
  for (let index = 0; index < text.length;) {
    const character = text[index]!;
    if (character !== '"') {
      depth += Number(character === "{" || character === "[") - Number(character === "}" || character === "]");
      index += 1;
      continue;
    }
    const end = endOfText(text, index);
    const colon = skipSpace(text, end);
    if (depth === 1 && text[colon] === ":" && JSON.parse(text.slice(index, end)) === name) {
      places.push(skipSpace(text, colon + 1));
    }
    index = end;
  }
  return places;
}

/** The text with the other value, or undefined if it is not known for sure which part of it that is. */
export function withAutoMerge(text: string, value: boolean): string | undefined {
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    return undefined;
  }
  const old = (settings as Record<string, unknown> | null)?.[NAME];
  const [place, ...others] = typeof old === "boolean" && !Array.isArray(settings) ? placesOf(text, NAME) : [];
  if (place === undefined || others.length > 0 || !text.startsWith(String(old), place)) {
    return undefined;
  }
  return `${text.slice(0, place)}${value}${text.slice(place + String(old).length)}`;
}

/** Reads the bytes as text and only accepts what comes back as the same bytes. */
async function readExactly(file: string): Promise<string> {
  const bytes = await whileBusy(() => readFile(file));
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw new NotWritten("The settings file holds characters that cannot be read, so nothing was changed.");
  }
  return text;
}

/**
 * Changes the switch in the settings file. `seen` is the value that the person saw. If the file says something else by now or cannot be
 * read, nothing is written. `beforeWrite` is only for a test that changes the file in the last moment.
 */
export async function changeAutoMerge(
  { file, value, seen, stateFolder, now }: { file: string; value: boolean; seen: boolean; stateFolder: string; now: Date }, beforeWrite: () => Promise<void> = async () => {},
): Promise<void> {
  const text = await readExactly(file).catch((error: unknown) => {
    throw error instanceof NotWritten ? error : new NotWritten("The settings file cannot be read, so nothing was changed.");
  });
  const changed = withAutoMerge(text, value);
  if (changed === undefined) {
    throw new NotWritten("The settings file is damaged or names this switch in an unusual way, so nothing was changed.");
  }
  if (withAutoMerge(text, seen) !== text) {
    throw new NotWritten("The settings file was changed meanwhile, so nothing was written. The switch shows its newest state now.");
  }
  await beforeWrite();
  if ((await readExactly(file)) !== text) {
    throw new NotWritten("The settings file was changed in this moment, so nothing was written. Try it again.");
  }
  await writeFileAtomic(file, changed);
  await mkdir(stateFolder, { recursive: true });
  await appendFile(path.join(stateFolder, HISTORY_FILE), `${JSON.stringify({ time: now.toISOString(), autoMerge: value })}\n`, "utf8");
}
