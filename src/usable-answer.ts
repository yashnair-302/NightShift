import type { AskAgent } from "./agent.ts";
import { withoutCodeBlock } from "./text.ts";

const ANSWER_TRIES = 2;
/** The question before it is JSON on one line, so this cannot be a part of that. */
const CORRECTION = "\n\nYour last answer was refused: ";

/** The same question once more, with what was wrong with the last answer, or unchanged if nothing was. */
export const questionAfter = (data: string, problem: string): string =>
  (problem === "" ? data : `${data}${CORRECTION}${problem}. Answer with the JSON only.`);

/** The question without what was wrong with an earlier answer. */
export const firstQuestion = (input: string): string => input.split(CORRECTION)[0]!;

/** The fields of a JSON answer, or undefined if it is not JSON. */
export function fieldsOf(answer: string): Record<string, unknown> | undefined {
  try {
    return (JSON.parse(withoutCodeBlock(answer)) ?? {}) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Asks once more, with what was wrong, if `read` returns a problem as text. A second problem is an error. */
export async function askUntilUsable<T extends object>(
  ask: AskAgent, data: string, logged: Parameters<AskAgent>[1], read: (answer: string) => T | string,
): Promise<T> {
  let problem = "";
  for (let answers = 1; answers <= ANSWER_TRIES; answers += 1) {
    const result = read(await ask(questionAfter(data, problem), logged));
    if (typeof result !== "string") {
      return result;
    }
    problem = result;
  }
  throw new Error(`the agent gave an invalid answer ${ANSWER_TRIES} times: ${problem}`);
}
