/* What npm says about vulnerable packages and releases, asked in the container. Without git and without a container. */
import { expect, test } from "vitest";
import type { ContainerFolders, WorkFolder } from "../src/container-folder.ts";
import { createGitHub } from "../src/github.ts";
import type { Job } from "../src/job.ts";
import type { ProgramRun } from "../src/program.ts";
import { createLook, type LookOptions } from "../src/still-there.ts";
import { fakeContainer } from "./fake-container.ts";

const LOCK_JOB: Job = { id: "deps-lockfile-1", title: "t", instructions: "i", package: { kind: "lockfile", packages: [{ name: "minimist", severity: "high" }] } };

function setUp(audit: Partial<ProgramRun>, npm: Partial<ProgramRun>[] = []) {
  const names: string[] = [];
  const folders: ContainerFolders = {
    use: async ({ name }, work) => {
      names.push(name);
      return work({ run: async () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: false, ...audit }) } as unknown as WorkFolder);
    },
  };
  const options: LookOptions = {
    fetchBase: async () => "base", git: async () => "{}", targetRepo: "repo", githubRepo: "owner/target", folderName: "check-shift", folders, container: fakeContainer({ npm }).container,
    sonar: { latestAnalysis: async () => undefined, openIssues: async () => [] },
    github: { read: async () => Promise.reject(new Error("away")), openPulls: async () => [], changedFiles: async () => [] }, now: () => new Date("2026-12-23T18:00:00Z"),
  };
  return { look: createLook(options), names };
}

test("a lockfile job is solved once npm audit names none of its packages, and not known if npm gives no answer", async () => {
  const { look, names } = setUp({ stdout: JSON.stringify({ vulnerabilities: { minimist: {} } }) });
  expect([await look.standing(LOCK_JOB), await look.standing(LOCK_JOB)]).toEqual(["there", "there"]);
  expect(names).toEqual(["check-shift"]);
  expect(await setUp({ stdout: '{"vulnerabilities":{"other":{}}}' }).look.standing(LOCK_JOB)).toBe("solved");
  for (const audit of [{ stdout: '{"error":{}}' }, { stdout: "npm ERR! network" }, { timedOut: true }]) {
    expect(await setUp(audit).look.standing(LOCK_JOB)).toBe("not known");
  }
});

test("a job that names neither a package nor a file can never be called solved", async () => {
  expect(await setUp({}).look.standing({ id: "mine", title: "t", instructions: "i" })).toBe("not known");
});

test("a package with one version is read, and npm is not asked about a name that it could take for an option", async () => {
  const { look } = setUp({}, [{ stdout: JSON.stringify({ time: { "5.0.0": "2026-01-01T00:00:00Z", "5.1.0": "soon" }, versions: "5.0.0" }) }, { exitCode: 1 }]);
  expect(await look.releases("one")).toEqual([{ version: "5.0.0", releasedAt: "2026-01-01T00:00:00.000Z" }]);
  await expect(look.releases("two")).rejects.toThrow("npm did not say which versions of two there are");
  await expect(look.releases("--registry")).rejects.toThrow("npm is not asked");
});

test("GitHub is only read for the open pull requests and their files", async () => {
  const calls: string[][] = [];
  const pull = {
    number: 7, html_url: "u", state: "open", merged_at: null, draft: false, mergeable: null, merge_commit_sha: null, body: null,
    base: { ref: "main", repo: { full_name: "o/r" } }, head: { ref: "x", sha: "s", repo: null },
  };
  const github = createGitHub({
    repo: "o/r", waitSeconds: 1,
    gh: async (args) => {
      calls.push([...args]);
      return { exitCode: 0, stderr: "", timedOut: false, stdout: JSON.stringify(args.at(-1)!.includes("/files") ? [{ filename: "a.png" }, { filename: "package.json", patch: "+x" }] : [pull]) };
    },
  });
  expect(await github.openPulls()).toMatchObject([{ number: 7, headRepo: null, isOpen: true }]);
  expect(await github.changedFiles(7)).toEqual([{ path: "a.png", patch: null }, { path: "package.json", patch: "+x" }]);
  expect(calls.map((args) => args.slice(-2))).toEqual([["GET", "repos/o/r/pulls?state=open&per_page=100&page=1"], ["GET", "repos/o/r/pulls/7/files?per_page=100&page=1"]]);
});
