import type { Git } from "./git.ts";

export interface MergeCandidate {
  id: string;
  /** Null if the pull request does not hold a commit that the crew knows. */
  commit: string | null;
}

export interface MergeTry {
  id: string;
  result: "clean" | "conflicts with the base branch" | "conflicts with the ones before it" | "not tried";
  /** Why it was not tried, else null. */
  problem: string | null;
}

const PERSON = { NAME: "NightShift", EMAIL: "nightshift@localhost", DATE: "2000-01-01T00:00:00Z" };
/** Only for the commits of a try, which no branch ever holds. */
const IDENTITY = Object.fromEntries(
  Object.entries(PERSON).flatMap(([name, value]) => [[`GIT_AUTHOR_${name}`, value], [`GIT_COMMITTER_${name}`, value]]),
);

/** Git ends with exit code 1 for a conflict. It does so for a missing commit too, so that is checked before. */
const isConflict = (error: unknown): boolean => ((error as Error).cause as { code?: unknown } | undefined)?.code === 1;

/** Merges the commits one after the other, only as loose objects: no branch and no worktree changes. */
export async function tryMerges(git: Git, repo: string, base: string | null, candidates: readonly MergeCandidate[]): Promise<MergeTry[]> {
  /** The merged tree, or undefined after a conflict. */
  const merge = async (onto: string, commit: string): Promise<string | undefined> => {
    try {
      return (await git(["merge-tree", "--write-tree", "--no-messages", onto, commit], { cwd: repo })).trim();
    } catch (error) {
      if (isConflict(error)) {
        return undefined;
      }
      throw error;
    }
  };

  let tip = base;
  const tryOne = async ({ id, commit }: MergeCandidate): Promise<MergeTry> => {
    if (tip === null || base === null) {
      return { id, result: "not tried", problem: "the commit of the base branch is not known" };
    }
    if (commit === null) {
      return { id, result: "not tried", problem: "it does not hold the commit that the crew checked" };
    }
    try {
      for (const needed of [base, commit]) {
        await git(["cat-file", "-e", `${needed}^{commit}`], { cwd: repo });
      }
      const tree = await merge(tip, commit);
      if (tree === undefined) {
        const isAlone = tip === base || (await merge(base, commit)) === undefined;
        return { id, result: isAlone ? "conflicts with the base branch" : "conflicts with the ones before it", problem: null };
      }
      tip = (await git(["commit-tree", tree, "-p", tip, "-p", commit, "-m", "A merge that is only tried"], { cwd: repo, env: IDENTITY })).trim();
      return { id, result: "clean", problem: null };
    } catch (error) {
      return { id, result: "not tried", problem: (error as Error).message };
    }
  };

  const tries: MergeTry[] = [];
  for (const candidate of candidates) {
    tries.push(await tryOne(candidate));
  }
  return tries;
}
