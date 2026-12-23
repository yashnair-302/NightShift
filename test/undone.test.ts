/* Whether a merge was undone, from real commits in a local repo. Nothing is pushed or fetched. */
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createGit } from "../src/git.ts";
import { createHistory, isCommitId } from "../src/undone.ts";
import { GIT } from "./find-git.ts";
import { temporaryDirectory } from "./helpers.ts";
import { gitIn } from "./target-repo.ts";

const LINES = Array.from({ length: 20 }, (_, index) => `line ${index}`);

async function setUp() {
  const repo = await temporaryDirectory();
  gitIn(repo, "init", "--quiet", "--initial-branch=master");
  const commit = async (files: Record<string, string | null>, message: string): Promise<string> => {
    for (const [name, text] of Object.entries(files)) {
      await (text === null ? rm(path.join(repo, name)) : writeFile(path.join(repo, name), text));
    }
    gitIn(repo, "add", "--all");
    gitIn(repo, "commit", "--quiet", "--allow-empty", "-m", message);
    return gitIn(repo, "rev-parse", "HEAD");
  };
  await commit({ "a.txt": LINES.join("\n"), "b.txt": "b\n" }, "Start");
  const merge = await commit({ "a.txt": LINES.with(3, "changed").join("\n"), "new.txt": "new\n" }, "Update a (#12)\n\nNightShift-Job: a");
  const history = () => createHistory(createGit(GIT), repo, "owner/target", gitIn(repo, "rev-parse", "HEAD"));
  /** What git's own revert, and GitHub's button, make. */
  const back = { "a.txt": LINES.join("\n"), "new.txt": null };
  return { repo, commit, merge, back, history, undo: () => history().undoOf(merge, 12) };
}

describe("a merge", () => {
  test("stands while nothing undoes it", async () => {
    const { undo, commit } = await setUp();
    await commit({ "b.txt": "other\n" }, "Something else (#13)");
    expect(await undo()).toBeUndefined();
  });

  test("is undone by the commit of GitHub's Revert button, also if other lines were added meanwhile", async () => {
    const { undo, commit, merge } = await setUp();
    await commit({ "a.txt": ["top", ...LINES.with(3, "changed")].join("\n") }, "Add a line (#13)");
    const revert = await commit({ "a.txt": ["top", ...LINES].join("\n"), "new.txt": null }, `Revert "Update a" (#14)\n\nThis reverts commit ${merge}.`);
    expect(await undo()).toMatchObject({ commit: revert, isSure: true, at: expect.stringMatching(/^\d{4}-/) });
  });

  test("is undone by a squashed revert that names only the pull request of this project", async () => {
    const { undo, commit, back } = await setUp();
    const revert = await commit(back, 'Revert "Update a" (#14)\n\nReverts owner/target#12');
    expect(await undo()).toMatchObject({ commit: revert, isSure: true });
    const other = await setUp();
    await other.commit(other.back, 'Revert "Update a" (#14)\n\nReverts someone/else#12');
    expect(await other.undo()).toBeUndefined();
  });

  test("is undone at the time when the merge brings the revert to the base branch", async () => {
    const { repo, undo, commit, merge, back } = await setUp();
    gitIn(repo, "checkout", "--quiet", "-b", "revert-12");
    const revert = await commit(back, `Revert "Update a"\n\nThis reverts commit ${merge}.`);
    gitIn(repo, "checkout", "--quiet", "master");
    gitIn(repo, "merge", "--quiet", "--no-ff", "-m", "Merge pull request #14 from owner/revert-12", "revert-12");
    expect(await undo()).toMatchObject({ commit: revert, isSure: true, at: gitIn(repo, "log", "-1", "--format=%cI", "HEAD") });
  });

  test("is not called undone because of a message that only pretends to be a revert", async () => {
    const { undo, commit, merge } = await setUp();
    const fake = await commit({ "b.txt": "x\n" }, `Harmless\n\nThis reverts commit ${merge}.`);
    expect(await undo()).toMatchObject({ commit: fake, isSure: false });
    const quoted = await setUp();
    await quoted.commit(quoted.back, `Notes\n\nSomeone said: This reverts commit ${quoted.merge}. But no.`);
    expect(await quoted.undo()).toBeUndefined();
  });

  test("stands again after the revert was reverted", async () => {
    const { undo, commit, merge, back } = await setUp();
    const revert = await commit(back, `Revert "Update a"\n\nThis reverts commit ${merge}.`);
    await commit({ "a.txt": LINES.with(3, "changed").join("\n"), "new.txt": "new\n" }, `Reapply "Update a"\n\nThis reverts commit ${revert}.`);
    expect(await undo()).toBeUndefined();
  });

  test("names the later changes of the same files, but no revert", async () => {
    const { commit, merge, history } = await setUp();
    await commit({ "b.txt": "1\n" }, "Other file (#13)");
    const second = await commit({ "a.txt": LINES.with(3, "changed").with(9, "nine").join("\n") }, "Same file (#14)");
    const third = await commit({ "a.txt": LINES.with(3, "changed").with(12, "x").join("\n") }, "By hand");
    await commit({ "a.txt": "" }, `Revert "Same file"\n\nThis reverts commit ${second}.`);
    expect(await history().laterThan(merge)).toEqual([{ commit: second, number: 14, files: ["a.txt"] }, { commit: third, number: undefined, files: ["a.txt"] }]);
    expect(await history().laterThan("f".repeat(40))).toEqual([]);
  });
});

test("only 40 hexadecimal characters are a commit", async () => {
  expect([isCommitId("a".repeat(40)), isCommitId("a".repeat(39)), isCommitId(`${"a".repeat(39)}\n`), isCommitId("unknown"), isCommitId(null)]).toEqual([true, false, false, false, false]);
  const { history } = await setUp();
  expect(await history().undoOf("unknown", 12)).toBeUndefined();
});
