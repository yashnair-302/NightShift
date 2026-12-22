/** Shows characters that are invisible or reorder a line, so that a person sees what is really there. */
function showHidden(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    (character === "\t" ? character : `\\u{${character.codePointAt(0)!.toString(16)}}`));
}

/** Orders text the same way on every machine, whatever its language. */
export const compareText = (one: string, other: string): number => Number(one > other) - Number(one < other);

export const count = (number: number, word: string): string => `${number} ${word}${number === 1 ? "" : "s"}`;

export function shorten(text: string, longest: number): string {
  return text.length <= longest ? text : `${text.slice(0, longest)} [${text.length - longest} more characters]`;
}

/** One line of someone else's text: nothing hidden, and not endless. */
export function plainLine(text: string, longest = 300): string {
  return showHidden(shorten(text, longest));
}

/** Puts an agent's words on one line. */
export function oneLine(text: string, longest: number): string {
  return plainLine(text.split(/\s/).filter((word) => word !== "").join(" "), longest);
}

/** Someone else's words inside our own Markdown: one line, and no mark, mention or link in it works. */
export function safeWords(text: string, longest = 300): string {
  return oneLine(text, longest)
    .replaceAll(/[\\`*_[\]<>|~&]/g, String.raw`\$&`)
    .replaceAll(/[@#]/g, "$&\u200b")
    .replaceAll("://", ":\u200b//")
    .replaceAll(/www\./gi, (start) => `${start.slice(0, 3)}\u200b.`);
}

/** A Markdown code block that its contents cannot close, because its marks are longer than any inside. */
export function codeBlock(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((marks) => marks.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

/** Some models put JSON in a Markdown code block even when told not to. */
export function withoutCodeBlock(answer: string): string {
  const lines = answer.trim().split("\n");
  const isBlock = lines.length > 2 && lines[0]!.startsWith("```") && lines.at(-1)!.trim() === "```";
  return isBlock ? lines.slice(1, -1).join("\n") : answer;
}

/** A title on one line. The invisible space after @ and # keeps GitHub from making a mention or a link. */
export function safeTitle(title: string): string {
  const words = title.split(/\s/).filter((word) => word !== "").join(" ");
  return shorten(words, 200).replaceAll("@", "@\u200b").replaceAll("#", "#\u200b");
}
