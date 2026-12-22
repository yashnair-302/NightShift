import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { createChangeReader } from "../src/diff.ts";
import { createGit } from "../src/git.ts";
import type { Review } from "../src/job.ts";
import { isGitHubAddress } from "../src/remote.ts";
import { createSummaries } from "../src/summary.ts";
import { codeBlock, safeTitle } from "../src/text.ts";
import { GIT } from "./find-git.ts";
import { createTarget, gitIn } from "./target-repo.ts";

const job = { id: "job-1", title: "Fix one thing", instructions: "Fix it." };

/** The summary of a commit with these files; null removes one. */
async function summaryOf(files: Record<string, string | Buffer | null>, extra: { reviews?: Partial<Review>[]; note?: string } = {}) {
  const { repo, base } = await createTarget();
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(repo, name);
    await (contents === null ? rm(file) : writeFile(file, contents));
  }
  gitIn(repo, "add", "--all");
  gitIn(repo, "commit", "--quiet", "-m", "Change");
  const changes = createChangeReader(createGit(GIT), repo);
  const limits = { maxMergeFiles: 2, maxMergeLines: 60 };
  const summaries = createSummaries({ changes, limits });
  const commit = gitIn(repo, "rev-parse", "HEAD");
  const reviews = (extra.reviews ?? []).map((review): Review => ({
    attempt: 1, commit, verdict: "approve", reason: "Nothing is wrong.", advice: "", facts: [], ...review,
  }));
  const change = { job, worktreePath: "", baseCommit: base, commit, checks: { skeptic: "passed" }, reviews };
  return summaries.write(change, extra.note);
}

test("changed lines that hold a code block mark, a heading or hidden characters are shown as they are", async () => {
  const text = await summaryOf({ "a.txt": "````\n@@ -1 +1 @@\n++ x\n\u202eevil\n" }, { reviews: [{}], note: "One\nTwo" });
  expect(text).toContain("a.txt\n  line 1, now lines 1-4\n  - original\n  + ````\n  + @@ -1 +1 @@\n  + ++ x\n  + \\u{202e}evil\n");
  expect(text).toContain("Size: 1 file, 1 line removed, 4 lines added. Small: within the limit of 2 files and 60 changed lines.");
  expect(text).toContain("- Skeptic (an AI model): approved\n");
  expect(text).toContain("- Tests in the container: no result yet");
  expect(text.endsWith("\n\nOne\nTwo")).toBe(true);
  const block = codeBlock(text);
  expect(block.startsWith("`````text\n")).toBe(true);
  expect(block.split("\n").filter((line) => line.trim() === "`````")).toHaveLength(1);
});

test("the summary shows the Skeptic's concern, the facts and the review of the first try", async () => {
  const text = await summaryOf({ "a.txt": "fixed\n" }, {
    reviews: [
      { commit: "f".repeat(40), verdict: "reject", reason: "a.txt hides the cause", facts: ["an old fact"] },
      { attempt: 2, verdict: "person", reason: "a.txt may break callers", facts: ["a test changed"] },
    ],
  });
  expect(text).toContain("- Skeptic (an AI model): asks a person to look: a.txt may break callers\n");
  expect(text).toContain("Facts from code, so a person must merge:\n- a test changed\n");
  expect(text).toContain("Skeptic (an AI model) on try 1: rejected: a.txt hides the cause\n- an old fact");
  expect(await summaryOf({ "a.txt": "fixed\n" })).toContain("- Skeptic (an AI model): no review of this commit");
});

test("a large change shows its first lines and says how many are left out", async () => {
  const text = await summaryOf({
    "a.txt": "original\n", "b.txt": "line\n".repeat(100), "c.txt": "more\n", "d.txt": `${"x".repeat(400)}\n`,
  });
  expect(text).toContain("Large: over the limit");
  expect(text.split("\n").filter((line) => line === "  + line")).toHaveLength(60);
  expect(text).toContain("(2 more files)");
  expect(text).toContain("(42 more changed lines left out)");
});

test("new, deleted and binary files are named as such, and a binary file is never small", async () => {
  const text = await summaryOf({ "a.txt": null, "new.bin": Buffer.from([0, 1, 2, 0]) });
  expect(text).toContain("a.txt (deleted)\n  removed line 1\n  - original");
  expect(text).toContain("new.bin (new file, not a text file, so its lines are not shown)");
  expect(text).toContain("Large:");
});

test("a title stays on one line and mentions nobody", () => {
  expect(safeTitle("Fix\n @team  #12")).toBe("Fix @\u200bteam #\u200b12");
});

test.each([
  ["https://github.com/owner/target.git", true], ["https://github.com/Owner/Target", true], ["git@github.com:owner/target.git", true],
  ["ssh://git@github.com/owner/target", true], ["https://github.com/original/target.git", false], ["https://x@github.com/owner/target.git", false],
  ["https://github.com.evil.test/owner/target.git", false], ["http://github.com/owner/target.git", false], ["https://github.com/owner/target2", false],
])("the address %s is accepted: %s", (address, expected) => {
  expect(isGitHubAddress(address, "owner/target")).toBe(expected);
});
