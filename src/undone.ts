/*
 * What became of a merge on the base branch: whether a person undid it since then, and which later changes touched the same files.
 * It reads only the project's own git objects. What a commit says about itself is never enough: its lines count too.
 */
import { containsCommit, type Git } from "./git.ts";

/** The latest changes of the base branch that are compared with a merge. */
const MOST_CHANGES = 500;
const COMMIT = /^[0-9a-f]{40}$/;
const BY_COMMIT = /^This reverts commit ([0-9a-f]{40})\.$/;
const BY_NUMBER = /^Reverts ([\w.-]{1,100}\/[\w.-]{1,100})#(\d{1,9})$/;
const SQUASHED = /\(#(\d{1,9})\)$/;
const MERGED = /^Merge pull request #(\d{1,9}) /;

/** Only such an id may become a link or part of a command. */
export const isCommitId = (value: unknown): value is string => typeof value === "string" && COMMIT.test(value);

export interface Undo {
  /** The commit that undid the merge. */
  commit: string;
  at: string;
  /** False if a commit says that it undoes the merge, but changes other lines than exactly the opposite ones. */
  isSure: boolean;
}

/** A change on the base branch, with the number of its pull request if its title names one. */
export interface BaseChange {
  commit: string;
  number: number | undefined;
  files: string[];
}

export interface History {
  /** How a merge was undone, or undefined if it still stands. The number is that of its pull request. */
  undoOf(commit: string, number: number): Promise<Undo | undefined>;
  /** The changes after a merge that touched one of its files, the oldest first. Those that undo something are left out. */
  laterThan(commit: string): Promise<BaseChange[]>;
}

interface Revert {
  commit: string;
  at: string;
  /** The ids and the pull requests that it says it undoes. */
  ids: string[];
  numbers: number[];
  /** The number of its own pull request, by which a later one may undo it. */
  own: number | undefined;
}

function numberIn(subject: string): number | undefined {
  const found = SQUASHED.exec(subject)?.[1] ?? MERGED.exec(subject)?.[1];
  return found === undefined ? undefined : Number(found);
}

function readRevert(entry: string, repo: string): Revert {
  const [commit = "", at = "", ...message] = entry.split("\n").map((line) => line.trim());
  const numbers = message.flatMap((line) => {
    const [, name, number] = BY_NUMBER.exec(line) ?? [];
    return name?.toLowerCase() === repo.toLowerCase() ? [Number(number)] : [];
  });
  return { commit, at, ids: message.flatMap((line) => BY_COMMIT.exec(line)?.[1] ?? []), numbers, own: numberIn(message[0] ?? "") };
}

function readChange(entry: string): BaseChange {
  const [commit = "", subject = "", ...files] = entry.split("\n");
  return { commit, number: numberIn(subject), files: files.filter((file) => file !== "") };
}

/** Only what a patch changes, without the places, which move when other lines are added before them. */
const changedLines = (patch: string): string => patch.split("\n").filter((line) => !line.startsWith("@@ ") && !line.startsWith("index ")).join("\n");

/** Looks at the history of `base`. `repo` is the fork, as `owner/name`. Each question to git is asked only once. */
export function createHistory(git: Git, targetRepo: string, repo: string, base: string): History {
  const run = (args: string[]): Promise<string> => git(args, { cwd: targetRepo });
  const entriesOf = (output: string): string[] => output.split("\0").filter((entry) => entry.trim() !== "");
  const diff = async (from: string, to: string): Promise<string> =>
    changedLines(await run(["diff-tree", "-r", "-p", "--text", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "-U0", from, to]));

  let reverts: Promise<Revert[]> | undefined;
  /** Every commit that says it undoes something, the newest first. */
  const readReverts = (): Promise<Revert[]> => {
    reverts ??= run([
      "log", "-z", "--no-show-signature", "--format=%H%n%cI%n%B", "--grep=^This reverts commit [0-9a-f]\\{40\\}", "--grep=^Reverts [^ ]*#[0-9]", base,
    ]).then((output) => entriesOf(output).map((entry) => readRevert(entry, repo)));
    return reverts;
  };

  const isOpposite = async (one: string, other: string): Promise<boolean> => {
    try {
      const undone = await diff(other, `${other}^`);
      return undone !== "" && undone === (await diff(`${one}^`, one));
    } catch {
      // The very first commit has none before it, and an old one may be gone.
      return false;
    }
  };

  /** When a commit came to the base branch, which can be later than when it was made. */
  const arrival = async ({ commit, at }: Revert): Promise<string> => {
    const path = (await run(["log", "--first-parent", "--ancestry-path", "--format=%P %cI", `${commit}..${base}`])).split("\n").filter((line) => line !== "");
    const first = path.at(-1)?.split(" ") ?? [];
    // A merge brings it along as its second parent. Else it was on the branch itself.
    return first.length > 2 && first[0] !== commit ? first.at(-1)! : at;
  };

  const find = async (commit: string, number: number | undefined, seen: ReadonlySet<string>): Promise<Undo | undefined> => {
    const named = (await readReverts()).filter((one) => !seen.has(one.commit) && (one.ids.includes(commit) || (number !== undefined && one.numbers.includes(number))));
    let unsure: Undo | undefined;
    for (const one of named) {
      if (one.commit === commit || !(await containsCommit(git, targetRepo, commit, one.commit))) {
        continue;
      }
      // Undoing the undoing brings the change back.
      if ((await find(one.commit, one.own, new Set([...seen, commit])))?.isSure === true) {
        continue;
      }
      if (await isOpposite(commit, one.commit)) {
        return { commit: one.commit, at: await arrival(one), isSure: true };
      }
      unsure ??= { commit: one.commit, at: await arrival(one), isSure: false };
    }
    return unsure;
  };

  let changes: Promise<BaseChange[]> | undefined;
  const readChanges = (): Promise<BaseChange[]> => {
    changes ??= run(["log", "--first-parent", "-m", "--name-only", "--no-renames", "--no-show-signature", `--max-count=${MOST_CHANGES}`, "--format=%x00%H%n%s", base])
      .then((output) => entriesOf(output).map(readChange));
    return changes;
  };

  return {
    async undoOf(commit, number) {
      return isCommitId(commit) ? find(commit, number, new Set()) : undefined;
    },
    async laterThan(commit) {
      const all = await readChanges();
      const place = all.findIndex((change) => change.commit === commit);
      const files = new Set(all[place]?.files);
      const undoing = new Set((await readReverts()).map((one) => one.commit));
      return all.slice(0, Math.max(0, place)).filter((change) => !undoing.has(change.commit) && change.files.some((file) => files.has(file))).toReversed();
    },
  };
}
