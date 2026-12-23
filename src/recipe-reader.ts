/* Reads the output of a package tool or a registry as a recipe says. Whatever it says is only data, so names and versions are checked strictly. */
import { levelOf, parseVersion } from "./dependency-scout.ts";
import type { UpdateLevel } from "./job.ts";
import type { Reader } from "./recipes.ts";

export interface Entry {
  name: string;
  /** Without a "v" at its start. */
  version: string;
  to?: string;
  /** Undefined if there is none or if it is no date. */
  date?: string;
}

export interface Read {
  entries: Entry[];
  /** How many lines ask for a package in a form that the recipe does not name. */
  others: number;
  /** How many entries had a name or a version with characters that none may have. */
  refused: number;
}

const LONGEST_NAME = 214;
const LONGEST_VERSION = 100;

/** Names become whole words of a command and parts of an address, so no other characters are let in. */
export const isSafeName = (name: string): boolean =>
  name.length <= LONGEST_NAME && /^[A-Za-z0-9@_][\w.@/:+~-]*$/.test(name) && !name.split("/").some((part) => part === "" || part === "." || part === "..");
export const isSafeVersion = (version: string): boolean => version.length <= LONGEST_VERSION && /^[A-Za-z0-9][\w.+!~-]*$/.test(version);

const withoutV = (version: string): string => (/^v\d/i.test(version) ? version.slice(1) : version);

/** Several JSON values, one after the other. It only counts brackets outside texts. */
export function splitJson(text: string): string[] {
  const values: string[] = [];
  let [start, depth, inText] = [0, 0, false];
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (inText) {
      if (character === "\\") {
        index += 1;
      } else if (character === '"') {
        inText = false;
      }
    } else if (character === '"') {
      inText = true;
    } else if (character === "{" || character === "[") {
      depth += 1;
    } else if (character === "}" || character === "]") {
      depth -= 1;
      if (depth === 0) {
        values.push(text.slice(start, index + 1));
        start = index + 1;
      }
    }
  }
  if (text.slice(start).trim() !== "") {
    values.push(text.slice(start));
  }
  return values;
}

/** One step into a value. `*` stands for every entry of a list or an object. */
const stepInto = (value: unknown, part: string): unknown[] => {
  if (typeof value !== "object" || value === null) {
    return [];
  }
  if (part === "*") {
    return Object.values(value);
  }
  return Object.hasOwn(value, part) ? [(value as Record<string, unknown>)[part]] : [];
};

const at = (value: unknown, place: string): unknown[] =>
  (place === "" ? [value] : place.split(".").reduce<unknown[]>((values, part) => values.flatMap((one) => stepInto(one, part)), [value]));

/** The entries at a place: those of a list, or those of an object with their keys. */
function entriesAt(value: unknown, place: string): [key: string, entry: unknown][] {
  return at(value, place).flatMap((found): [string, unknown][] => {
    if (Array.isArray(found)) {
      return found.map((entry) => ["", entry]);
    }
    // The last step was already into the single entries.
    return place.endsWith("*") && typeof found === "object" && found !== null ? [["", found]] : Object.entries((found ?? {}) as object);
  });
}

function fieldOf([key, entry]: [string, unknown], field: string | undefined): string | undefined {
  if (field === undefined) {
    return undefined;
  }
  const value = field === "" ? key : at(entry, field)[0];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function isSkipped(entry: unknown, fields: readonly string[]): boolean {
  return fields.some((field) => {
    const isOpposite = field.startsWith("!");
    const value = at(entry, isOpposite ? field.slice(1) : field)[0];
    return isOpposite ? value === false : value !== undefined && value !== false && value !== null && value !== "";
  });
}

/** The values of a line that has exactly this form, or undefined. Every part between two placeholders is looked for once, so it is never slow. */
export function matchLine(form: string, line: string): Record<string, string> | undefined {
  const parts = form.split(/\{(\w+)\}/);
  const found: Record<string, string> = {};
  if (!line.startsWith(parts[0]!)) {
    return undefined;
  }
  let place = parts[0]!.length;
  for (let index = 1; index < parts.length; index += 2) {
    const [name, after] = [parts[index]!, parts[index + 1]!];
    const end = after === "" ? line.length : line.indexOf(after, place);
    if (end === -1) {
      return undefined;
    }
    found[name] = line.slice(place, end);
    place = end + after.length;
  }
  return place === line.length ? found : undefined;
}

type Raw = { name?: string | undefined; version?: string | undefined; to?: string | undefined; date?: string | undefined };

function readLines(text: string, { lines = [], comment }: Reader): { raw: Raw[]; others: number } {
  const raw: Raw[] = [];
  let others = 0;
  for (const line of text.split("\n").map((one) => one.trim()).filter((one) => one !== "" && (comment === undefined || !one.startsWith(comment)))) {
    // A form can fit with a value that holds a space, and then it is another form.
    const found = lines.map((form) => matchLine(form, line)).find((one) => one !== undefined && !/\s/.test(`${one["name"] ?? ""}${one["version"] ?? ""}`));
    if (found === undefined) {
      others += 1;
    } else {
      raw.push(found);
    }
  }
  return { raw, others };
}

function readJson(text: string, reader: Reader): Raw[] {
  const parse = (one: string): unknown => {
    try {
      return JSON.parse(one) as unknown;
    } catch {
      throw new Error("its answer is not JSON");
    }
  };
  const values = reader.as === "json" ? [parse(text)] : splitJson(text).map(parse);
  const entries = reader.as === "json"
    ? values.flatMap((value) => (reader.at ?? [""]).flatMap((place) => entriesAt(value, place)))
    : values.map((value): [string, unknown] => ["", value]);
  return entries.filter(([, entry]) => !isSkipped(entry, reader.skip ?? [])).map((one) => ({
    name: fieldOf(one, reader.name), version: fieldOf(one, reader.version), to: fieldOf(one, reader.to), date: fieldOf(one, reader.date),
  }));
}

/** Reads every package. `name` is for an answer about one package only. It throws if a JSON answer is broken. */
export function readEntries(text: string, reader: Reader, name?: string): Read {
  const { raw, others } = reader.as === "lines" ? readLines(text, reader) : { raw: readJson(text, reader), others: 0 };
  const result: Read = { entries: [], others, refused: 0 };
  for (const one of raw) {
    const entry: Raw = { ...one, name: name ?? one.name };
    if (entry.name === undefined || entry.version === undefined) {
      continue;
    }
    const [version, to] = [withoutV(entry.version), entry.to === undefined ? undefined : withoutV(entry.to)];
    if (!isSafeName(entry.name) || !isSafeVersion(version) || (to !== undefined && !isSafeVersion(to))) {
      result.refused += 1;
      continue;
    }
    const time = entry.date === undefined ? Number.NaN : Date.parse(entry.date);
    result.entries.push({ name: entry.name, version, ...(to === undefined ? {} : { to }), ...(Number.isNaN(time) ? {} : { date: new Date(time).toISOString() }) });
  }
  return result;
}

const numbersOf = (version: string): number[] | undefined => (/^\d{1,9}(?:\.\d{1,9}){0,5}$/.test(version) ? version.split(".").map(Number) : undefined);

/**
 * How big the step is, or undefined if it is none or if nobody can say. Only versions of three plain numbers promise what a small step
 * is, so any other step counts as a major one, which waits for a person.
 */
export function stepOf(from: string, to: string): UpdateLevel | undefined {
  if (parseVersion(from)?.prerelease === false && parseVersion(to)?.prerelease === false) {
    return levelOf(from, to);
  }
  const [one, other] = [numbersOf(from), numbersOf(to)];
  if (one === undefined || other === undefined) {
    return undefined;
  }
  const place = Array.from({ length: Math.max(one.length, other.length) }, (_, index) => index).find((index) => (one[index] ?? 0) !== (other[index] ?? 0));
  return place !== undefined && (other[place] ?? 0) > (one[place] ?? 0) ? "major" : undefined;
}

/** Puts the values into the words of a command. Each word stays one word. */
export const fill = (words: readonly string[], values: Readonly<Record<string, string>>): string[] =>
  words.map((word) => word.replaceAll(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(values, name) ? values[name]! : whole)));
