/* Used by tests and by the processes they start, so nothing here may import Vitest. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TestSeams } from "../src/services.ts";
import type { FakeDocker } from "./fixtures/fake-docker.ts";
import type { FakeGitHub } from "./fixtures/fake-gh.ts";

const scriptOf = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

export async function writeFakes(root: string, origin: string, github: Partial<FakeGitHub> = {}, docker: Partial<FakeDocker> = {}) {
  const folder = path.join(root, "services");
  await mkdir(folder, { recursive: true });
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
    ghArguments: [scriptOf("fake-gh.ts"), folder],
    dockerArguments: [scriptOf("fake-docker.ts"), folder],
    isExpectedAddress: () => true,
  };
}

/** SonarQube's answers when it has analysed the head of every pull request. */
export function sonarAnswer(address: string, commit: string, status = "OK"): unknown {
  if (address === "api/project_pull_requests/list") {
    return { pullRequests: [{ key: "1", commit: { sha: commit }, analysisDate: "today" }] };
  }
  return address === "api/issues/search"
    ? { paging: { total: 0 }, issues: [] }
    : { projectStatus: { status, conditions: [] } };
}
