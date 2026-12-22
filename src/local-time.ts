const two = (value: number): string => String(value).padStart(2, "0");

/** Local time, as in "2026-12-22 22:00". A time that an old file does not hold is "not known". */
export function localTime(time: string): string {
  const date = new Date(time);
  return Number.isNaN(date.getTime())
    ? "not known"
    : `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function zoneOf(time: string): string {
  const minutes = -new Date(time).getTimezoneOffset();
  const size = Math.abs(minutes);
  return `UTC${minutes < 0 ? "-" : "+"}${two(Math.floor(size / 60))}:${two(size % 60)}`;
}
