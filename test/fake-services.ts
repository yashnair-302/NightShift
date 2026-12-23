/* Used by tests and by the processes they start, so nothing here may import Vitest. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TestSeams } from "../src/services.ts";
import { fakeGuard } from "./fake-guard.ts";
import type { FakeAnswer } from "./fixtures/fake-claude.ts";
import type { FakeDocker } from "./fixtures/fake-docker.ts";
import type { FakeGitHub } from "./fixtures/fake-gh.ts";

const scriptOf = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

/** Without `answers`, the babysitter's answers are empty and so never usable. Without `reviews`, the Skeptic approves. */
export async function writeFakes(
  root: string, origin: string, github: Partial<FakeGitHub> = {}, docker: Partial<FakeDocker> = {}, answers: FakeAnswer[] = [],
  reviews: FakeAnswer[] = [],
) {
  const folder = path.join(root, "services");
  await mkdir(path.join(folder, "claude"), { recursive: true });
  await writeFile(path.join(folder, "claude", "plan.json"), JSON.stringify(answers));
  await writeFile(path.join(folder, "claude", "skeptic.json"), JSON.stringify(reviews));
  const state: FakeGitHub = {
    origin,
    login: "owner",
    repo: { full_name: "owner/target", archived: false, default_branch: "master", permissions: { push: true } },
    pulls: [],
    checkRuns: [],
    statuses: [],
    failures: [],
    newPull: {},
    ...github,
  };
  await writeFile(path.join(folder, "github.json"), JSON.stringify(state));
  await writeFile(path.join(folder, "docker.json"), JSON.stringify({ running: true, startedAt: "first", commands: {}, ...docker }));
  return folder;
}

export async function readGitHub(folder: string): Promise<FakeGitHub> {
  return JSON.parse(await readFile(path.join(folder, "github.json"), "utf8")) as FakeGitHub;
}

export function seamsFor(folder: string, planFolder: string): TestSeams {
  return {
    tirionArguments: [scriptOf("fake-tirion.ts"), planFolder],
    claudeArguments: [scriptOf("fake-claude.ts"), path.join(folder, "claude")],
    ghArguments: [scriptOf("fake-gh.ts"), folder],
    dockerArguments: [scriptOf("fake-docker.ts"), folder],
    isExpectedAddress: () => true,
    guard: fakeGuard().seams,
  };
}

/** SonarQube's answers when it has analysed the head of every pull request. */
export function sonarAnswer(address: string, commit: string, status = "OK", issues: unknown[] = []): unknown {
  if (address === "api/project_pull_requests/list") {
    return { pullRequests: [{ key: "1", commit: { sha: commit }, analysisDate: "today" }] };
  }
  return address === "api/issues/search"
    ? { paging: { total: issues.length }, issues }
    : { projectStatus: { status, conditions: [] } };
}
