import type { GitHub, PullRequest } from "./github.ts";

export type ListingGitHub = Partial<Pick<GitHub, "allPulls">>;

export interface PullList {
  /**
   * A pull request from GitHub's list, or undefined if the list does not hold it. The list never says whether there is a
   * conflict. It throws if the list could not be read that far.
   */
  find(number: number): Promise<PullRequest | undefined>;
  /** The same for one that is merged or closed. For any other one, or without an answer, a single question is needed. */
  findClosed(number: number): Promise<PullRequest | undefined>;
}

/** Asks for the list once, at the first question. */
export function createPullList({ allPulls }: ListingGitHub): PullList {
  let answer: Promise<{ pulls: Map<number, PullRequest>; problem: Error | undefined }> | undefined;
  const read = () => {
    answer ??= (allPulls?.() ?? Promise.resolve({ pulls: [], problem: undefined }))
      .then(({ pulls, problem }) => ({ pulls: new Map(pulls.map((pull) => [pull.number, pull])), problem }));
    return answer;
  };
  return {
    async find(number) {
      const { pulls, problem } = await read();
      const found = pulls.get(number);
      if (found === undefined && problem !== undefined) {
        throw problem;
      }
      return found;
    },
    async findClosed(number) {
      const found = (await read()).pulls.get(number);
      return found?.isOpen === false ? found : undefined;
    },
  };
}
