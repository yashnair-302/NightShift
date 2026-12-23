/* Reads when a usage limit ends from the words of Claude Code or Tirion. Long input must stay fast, so it is cut into short pieces first. */

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
/** Longer than any date, time and time zone that follows the word "resets". */
const LONGEST_TIME = 120;
/** A time without a date that lies further back is meant for the next day. The message is always new, and no limit of hours lasts this long. */
const JUST_REACHED_MS = 12 * 3_600_000;
const DAY_MS = 86_400_000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** A time on the clock of some place. The month counts from 0. */
interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** `isReached`: the text names a reset time that has just passed, so the limit must end any moment. */
export type Reset = { at: Date } | { isReached: true } | undefined;

/** Adds up a text such as "4h 16m", in which every number is followed by its unit. */
function durationMs(text: string): number {
  const counts = text.match(/\d+/g) ?? [];
  const units = [...text.matchAll(/\d\s*([dhms])/gi)].map(([, unit]) => UNIT_MS[unit!.toLowerCase()] ?? 0);
  return units.reduce((sum, unitMs, index) => sum + Number(counts[index]) * unitMs, 0);
}

/** The first date and time that follows "resets" on the same line. */
function findDate(text: string): RegExpExecArray | null {
  for (const line of text.split("\n")) {
    const start = line.search(/resets/i);
    const found = start === -1 ? null : /(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)/i.exec(line.slice(start));
    if (found !== null) {
      return found;
    }
  }
  return null;
}

/** What the clocks of a time zone show at a moment. */
function wallTime(at: number, format: Intl.DateTimeFormat): WallTime {
  const parts = new Map(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  const get = (name: Intl.DateTimeFormatPartTypes): number => parts.get(name) ?? 0;
  return { year: get("year"), month: get("month") - 1, day: get("day"), hour: get("hour"), minute: get("minute") };
}

const asUtc = ({ year, month, day, hour, minute }: WallTime): number => Date.UTC(year, month, day, hour, minute);

/** The moment at which the clocks of a time zone show this. The second round puts right a change between summer and winter time. */
function momentOf(wanted: WallTime, format: Intl.DateTimeFormat): number {
  const target = asUtc(wanted);
  let at = target;
  for (let round = 0; round < 2; round += 1) {
    at += target - asUtc(wallTime(at, format));
  }
  return at;
}

/** The clocks of a named time zone, or of this laptop without a name. Undefined for a name that nobody knows. */
function clockOf(zone: string | undefined): Intl.DateTimeFormat | undefined {
  const parts = { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" } as const;
  try {
    return new Intl.DateTimeFormat("en-US", { ...parts, ...(zone === undefined ? {} : { timeZone: zone }) });
  } catch {
    return undefined;
  }
}

interface NamedTime {
  hour: number;
  minute: number;
  month?: number;
  day?: number;
  zone?: string;
}

/** Reads "5:50pm (Asia/Kolkata)", "at 1 pm" or "Dec 26, 5pm (UTC)", which must come first in the text. */
function readNamed(text: string): NamedTime | undefined {
  const open = text.indexOf("(");
  const close = text.indexOf(")", open);
  const words = (open === -1 ? text : text.slice(0, open)).toLowerCase().split(/[\s,]/).filter((word) => !["", "at", "on"].includes(word));
  const month = MONTHS.indexOf(words[0]?.slice(0, 3) ?? "");
  const day = Number(words[1]);
  const hasDate = month !== -1 && Number.isInteger(day) && day >= 1 && day <= 31;
  const [clock = "", half = ""] = hasDate ? words.slice(2) : words;
  const found = /^(\d{1,2})(?::([0-5]\d))?([ap]m)/.exec(/^[ap]m/.test(half) ? `${clock}${half}` : clock);
  const hour = Number(found?.[1]);
  if (found === null || hour < 1 || hour > 12) {
    return undefined;
  }
  // Another bracket further on, after other words, says nothing about this time.
  const isNext = open !== -1 && close !== -1 && words.length <= (hasDate ? 4 : 2);
  return {
    hour: (hour % 12) + (found[3] === "pm" ? 12 : 0), minute: Number(found[2] ?? 0), ...(hasDate ? { month, day } : {}),
    ...(isNext ? { zone: text.slice(open + 1, close).trim() } : {}),
  };
}

/** The moment that a named time means now: with a date the nearest one, else today's or the next day's. */
function resolve({ hour, minute, month, day, zone }: NamedTime, now: Date): Reset {
  const format = clockOf(zone);
  if (format === undefined) {
    return undefined;
  }
  if (month !== undefined && day !== undefined) {
    const { year } = wallTime(now.getTime(), format);
    const moments = [-1, 0, 1].map((years) => momentOf({ year: year + years, month, day, hour, minute }, format));
    const distance = (at: number): number => Math.abs(at - now.getTime());
    const nearest = moments.reduce((best, at) => (distance(at) < distance(best) ? at : best), Number.POSITIVE_INFINITY);
    return nearest > now.getTime() ? { at: new Date(nearest) } : { isReached: true };
  }
  // Around midnight, the time that is meant can also be yesterday's.
  const moments = [-1, 0, 1].map((days) => momentOf({ ...wallTime(now.getTime() + days * DAY_MS, format), hour, minute }, format));
  if (moments.some((at) => at <= now.getTime() && now.getTime() - at <= JUST_REACHED_MS)) {
    return { isReached: true };
  }
  const next = moments.find((at) => at > now.getTime());
  return next === undefined ? undefined : { at: new Date(next) };
}

/** "resets in 4h 16m" is preferred, then a local "(2026-10-11 15:42)", then "resets 5:50pm (Asia/Kolkata)". */
export function readReset(text: string, now: Date): Reset {
  const duration = /resets in ((?:\d+\s*(?:d|h|m|s)[a-z]*[\s,]*)+)/i.exec(text)?.[1];
  if (duration !== undefined) {
    return { at: new Date(now.getTime() + durationMs(duration)) };
  }
  const local = findDate(text);
  if (local !== null) {
    const date = new Date(`${local[1]}T${local[2]}:00`);
    const left = date.getTime() - now.getTime();
    if (Number.isNaN(left) || left < -JUST_REACHED_MS) {
      return undefined;
    }
    return left > 0 ? { at: date } : { isReached: true };
  }
  for (const part of text.split(/resets/i).slice(1)) {
    const named = readNamed(part.slice(0, LONGEST_TIME).split("\n")[0]!);
    if (named !== undefined) {
      return resolve(named, now);
    }
  }
  return undefined;
}
