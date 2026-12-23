const two = (value: number): string => String(value).padStart(2, "0");

/** Local time, as in "2026-12-22 22:00". A time that an old file does not hold is "not known". */
export function localTime(time: string): string {
  const date = new Date(time);
  return Number.isNaN(date.getTime())
    ? "not known"
    : `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The time of day as people say it, as in "3:12 PM". */
export function spokenClock(time: string): string {
  const date = new Date(time);
  const hours = date.getHours();
  return Number.isNaN(date.getTime()) ? "an unknown time" : `${hours % 12 === 0 ? 12 : hours % 12}:${two(date.getMinutes())} ${hours < 12 ? "AM" : "PM"}`;
}

/** The day as people say it, as in "24 December 2026". */
export function spokenDay(time: string): string {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? "an unknown day" : `${date.getDate()} ${MONTHS[date.getMonth()]!} ${date.getFullYear()}`;
}

/** "24 December 2026 at 2:14 AM". */
export const spokenTime = (time: string): string => `${spokenDay(time)} at ${spokenClock(time)}`;

/** The day of a local time, as in "2026-12-22". */
export const localDate = (time: string): string => (Number.isNaN(Date.parse(time)) ? "not known" : localTime(time).slice(0, 10));

/** The time of day with its seconds, as in "22:00:05". */
export const localClock = (time: string): string =>
  (Number.isNaN(Date.parse(time)) ? "not known" : `${localTime(time).slice(11)}:${two(new Date(time).getSeconds())}`);

export function zoneOf(time: string): string {
  const minutes = -new Date(time).getTimezoneOffset();
  const size = Math.abs(minutes);
  return `UTC${minutes < 0 ? "-" : "+"}${two(Math.floor(size / 60))}:${two(size % 60)}`;
}
