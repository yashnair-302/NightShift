import type { AskAgent } from "./agent.ts";
import type { Clock } from "./clock.ts";

const HOUR_MS = 60 * 60_000;

/**
 * Asks an agent only when its facts changed, and else gives its earlier answer, also one that was not usable.
 * `keyOf` leaves out of the question what is no news. The scope, such as a commit, is a fact that is not in the question.
 */
export function rememberAnswers(ask: AskAgent, keyOf: (input: string) => string = (input) => input): (scope?: string) => AskAgent {
  const answers = new Map<string, string>();
  return (scope = "") => async (input, logged) => {
    const key = JSON.stringify([scope, keyOf(input)]);
    const known = answers.get(key);
    if (known !== undefined) {
      return known;
    }
    const answer = await ask(input, logged);
    answers.set(key, answer);
    return answer;
  };
}

/** The age of a release grows every day, which alone is no reason to ask again. */
export const withoutAges = (input: string): string => input.replaceAll(/"ageInDays":\d+/g, "");

export type RememberFacts = <T>(commit: string, read: () => Promise<T>) => Promise<T>;

/** Remembers the facts of one commit for an hour. A failed read is not remembered, so the next look tries again. */
export function rememberForAnHour(clock: Clock): RememberFacts {
  let last: { commit: string; readAt: number; facts: Promise<unknown> } | undefined;
  return <T>(commit: string, read: () => Promise<T>): Promise<T> => {
    const now = clock.now().getTime();
    if (last?.commit !== commit || now - last.readAt >= HOUR_MS) {
      const latest = { commit, readAt: now, facts: read() };
      last = latest;
      latest.facts.catch(() => {
        if (last === latest) {
          last = undefined;
        }
      });
      return latest.facts;
    }
    return last.facts as Promise<T>;
  };
}
