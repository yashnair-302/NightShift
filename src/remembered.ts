import type { AskAgent } from "./agent.ts";
import type { Clock } from "./clock.ts";
import { firstQuestion } from "./usable-answer.ts";

const HOUR_MS = 60 * 60_000;
const REFUSED_MS = 30 * 60_000;

/**
 * Asks an agent only when its facts changed, and else gives its earlier answer. One that was refused is kept only for
 * a while, so that it is not asked in every round and one bad moment does not last all night. `keyOf` leaves out of
 * the question what is no news. The scope, such as a commit, is a fact that is not in the question.
 */
export function rememberAnswers(ask: AskAgent, clock: Clock, keyOf: (input: string) => string = (input) => input): (scope?: string) => AskAgent {
  const answers = new Map<string, { answer: string; until: number }>();
  return (scope = "") => async (input, logged, isUsable = () => true) => {
    const keyFor = (question: string): string => JSON.stringify([scope, keyOf(question)]);
    const known = answers.get(keyFor(input));
    if (known !== undefined && clock.now().getTime() < known.until) {
      return known.answer;
    }
    const answer = await ask(input, logged, isUsable);
    if (isUsable(answer)) {
      // A corrected answer also answers the first question, whose own answer was refused.
      answers.set(keyFor(firstQuestion(input)), { answer, until: Infinity });
    } else {
      answers.set(keyFor(input), { answer, until: clock.now().getTime() + REFUSED_MS });
    }
    return answer;
  };
}

/** The age of a release grows every day, which alone is no reason to ask again. */
export const withoutAges = (input: string): string => input.replaceAll(/"ageInDays":\d+/g, "");

/** Remembers each answer by what it is about for an hour. One that failed is asked for again. */
export function rememberEach(clock: Clock): <T>(about: string, ask: () => Promise<T>) => Promise<T> {
  const known = new Map<string, { until: number; answer: Promise<unknown> }>();
  return <T>(about: string, ask: () => Promise<T>): Promise<T> => {
    const now = clock.now().getTime();
    [...known].filter(([, { until }]) => until <= now).forEach(([old]) => known.delete(old));
    const found = known.get(about) ?? { until: now + HOUR_MS, answer: ask() };
    known.set(about, found);
    found.answer.catch(() => known.delete(about));
    return found.answer as Promise<T>;
  };
}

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
