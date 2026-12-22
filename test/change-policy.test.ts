import { expect, test } from "vitest";
import { findForbiddenChange, type ChangedFile } from "../src/change-policy.ts";
import type { Job, PackageUpdate } from "../src/job.ts";

const update: PackageUpdate = {
  kind: "update", name: "left-pad", from: "1.2.0", to: "1.3.0", range: "^1.2.0", level: "minor", vulnerability: null, releasedAt: null,
};
const packageJob: Job = { id: "deps-left-pad", title: "Update", instructions: "Update it.", package: update };
const lockfileJob: Job = {
  id: "deps-lockfile", title: "Lockfile", instructions: "npm does it.", package: { kind: "lockfile", packages: [{ name: "minimist", severity: "high" }] },
};
const debtJob: Job = { id: "debt-1", title: "Fix", instructions: "Fix it." };

const manifest = (dependencies: Record<string, string>, extra: object = {}) =>
  JSON.stringify({ name: "target", dependencies, devDependencies: { vitest: "^5.0.0" }, ...extra });
const BEFORE = manifest({ "left-pad": "^1.2.0", lodash: "^4.0.0" });

function check(job: Job | undefined, files: ChangedFile[], after = BEFORE, before = BEFORE) {
  const readFile = async (_path: string, side: "old" | "new") => (side === "old" ? before : after);
  return findForbiddenChange(files, async () => "", { ...(job === undefined ? {} : { job }), readFile });
}

const both: ChangedFile[] = [{ path: "package.json", mode: "100644" }, { path: "package-lock.json", mode: "100644" }];

test("a package job may change the version of its own package, and the lockfile", async () => {
  expect(await check(packageJob, both, manifest({ "left-pad": "^1.3.0", lodash: "^4.0.0" }))).toBeUndefined();
  expect(await check(packageJob, both, manifest({ "left-pad": "1.3.0", lodash: "^4.0.0" }))).toBeUndefined();
  expect(await check(packageJob, [both[1]!])).toBeUndefined();
});

test.each<[string, string, string]>([
  ["another package", manifest({ "left-pad": "^1.3.0", lodash: "^4.1.0" }), "changes more than the version of left-pad"],
  ["another field", manifest({ "left-pad": "^1.3.0", lodash: "^4.0.0" }, { scripts: { test: "true" } }), "changes more than"],
  ["another version", manifest({ "left-pad": "^1.4.0", lodash: "^4.0.0" }), 'asks for "^1.4.0" of left-pad'],
  ["no version", manifest({ lodash: "^4.0.0" }), "removed from \"dependencies\""],
  ["broken JSON", "{", "cannot be read as JSON"],
])("a package job that changes %s is refused", async (_name, after, reason) => {
  expect(await check(packageJob, both, after)).toContain(reason);
});

test("a package job may only change the top package.json and package-lock.json, and delete neither", async () => {
  expect(await check(packageJob, [{ path: "sub/package.json", mode: "100644" }])).toContain("sub/package.json was changed, but this job may only change package.json and package-lock.json");
  expect(await check(packageJob, [{ path: "yarn.lock", mode: "100644" }])).toContain("yarn.lock was changed");
  expect(await check(packageJob, [{ path: "package-lock.json", mode: "000000" }])).toContain("package-lock.json was deleted");
});

test("the lockfile job may change only the lockfile", async () => {
  expect(await check(lockfileJob, [both[1]!])).toBeUndefined();
  expect(await check(lockfileJob, both)).toContain("package.json was changed, but this job may only change package-lock.json");
});

test("any other job may change no package file, and the other rules still apply to a package job", async () => {
  expect(await check(debtJob, [both[0]!])).toContain("only a package job may change a package file");
  expect(await check(undefined, [both[1]!])).toContain("only a package job");
  expect(await check(packageJob, [...both, { path: ".github/workflows/ci.yml", mode: "100644" }])).toContain("forbidden file");
  const sonar = await findForbiddenChange(both, async () => '+  "sonar": { "x": 1 }', { job: packageJob, readFile: async (_path, side) => (side === "old" ? BEFORE : manifest({ "left-pad": "^1.3.0", lodash: "^4.0.0" })) });
  expect(sonar).toContain("SonarQube");
});
