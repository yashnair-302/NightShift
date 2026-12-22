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

type Files = Record<string, string>;

/** The policy's answer for a job, when the repo goes from one set of files to another. */
function checkFiles(before: Files, after: Files, job: Job = debtJob) {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => before[path] !== after[path]);
  const files = paths.map((path) => ({ path, mode: path in after ? "100644" : "000000" }));
  return findForbiddenChange(files, async () => "", { job, readFile: async (path, side) => (side === "old" ? before : after)[path] });
}

test.each([
  "// nosonar", "// @ts-ignore", "// @TS-nocheck", "// @ts-expect-error", "/* ESLint-disable */", "/* istanbul ignore next */",
  "/* c8 ignore next */", "/* v8  ignore next */", "x = 1  # NoQA", "x = 1  #type: ignore",
])("a change that adds %j is refused, and one that moves or removes it is not", async (comment) => {
  expect(await checkFiles({ "a.ts": "one\n" }, { "a.ts": `one ${comment}\n` })).toMatch(/^a\.ts adds ".*", which hides a problem/);
  expect(await checkFiles({}, { "new.ts": comment })).toContain("new.ts adds");
  expect(await checkFiles({ "a.ts": `${comment}\none\n` }, { "a.ts": `one\n    ${comment}\n` })).toBeUndefined();
  expect(await checkFiles({ "a.ts": `one ${comment}\n` }, { "a.ts": "one\n" })).toBeUndefined();
  expect(await checkFiles({ "a.ts": comment }, { "b.ts": comment })).toBeUndefined();
});

test("a second one is refused even where one was, also in a package job, but a lockfile is not read", async () => {
  expect(await checkFiles({ "a.ts": "// NOSONAR\n" }, { "a.ts": "// NOSONAR\n// NOSONAR\n" }, packageJob)).toContain('adds "NOSONAR"');
  expect(await checkFiles({ "package-lock.json": "{}" }, { "package-lock.json": '{"integrity":"nosonar"}' }, lockfileJob)).toBeUndefined();
});

test("a deleted test file is refused, but a renamed one and any other deleted file are not", async () => {
  const text = "test('one', () => {}); // NOSONAR\n";
  for (const path of ["src/a.spec.ts", "a.test.js", "__tests__/a.js", "tests/test_a.py", "a_test.py"]) {
    expect(await checkFiles({ [path]: text }, {})).toBe(`the test file ${path} was deleted`);
  }
  expect(await checkFiles({ "a.test.ts": text }, { "b.test.ts": text })).toBeUndefined();
  expect(await checkFiles({ "a.test.ts": text }, { "b.ts": text })).toContain("was deleted");
  expect(await checkFiles({ "a.test.ts": text }, { "b.test.ts": "test('other', () => {});\n" })).toContain("was deleted");
  expect(await checkFiles({ "a.ts": text }, {})).toBeUndefined();
});

test.each([
  "it.skip('x')", "test.only('x')", "describe.todo('x')", "test.failing('x')", "it.skip.each([1])('x')", "xit('x')", "xtest('x')",
  "xdescribe('x')", "fit('x')", "fdescribe('x')", "xit.each([1])('x')", "@pytest.mark.skip", "@pytest.mark.skipif(x)", "@pytest.mark.xfail", "@unittest.skip('x')",
])("a test file that gets %j is refused, unless it was there before", async (call) => {
  const tests = "test('one')\ntest('two')\n";
  expect(await checkFiles({ "a.test.ts": tests }, { "a.test.ts": `${tests}${call}\n` })).toContain("a.test.ts disables tests");
  expect(await checkFiles({ "a.test.ts": `${call}\n${tests}` }, { "a.test.ts": `${tests}  ${call}\n` })).toBeUndefined();
  expect(await checkFiles({ "a.ts": tests }, { "a.ts": `${tests}${call}\n` })).toBeUndefined();
});

test("fewer tests are refused, more are not, and a name after a dot is no test", async () => {
  const two = "it('one'); test.each([1])('two'); pattern.test('x'); model.fit(1);";
  expect(await checkFiles({ "a.test.ts": two }, { "a.test.ts": "it('one'); pattern.test('x'); pattern.test('y');" })).toBe("a.test.ts has fewer tests than before: 2 before, 1 now");
  expect(await checkFiles({ "a.test.ts": two }, { "a.test.ts": `${two} it('three')` })).toBeUndefined();
  expect(await checkFiles({ "test_a.py": "def test_a():\ndef test_b():\n" }, { "test_a.py": "def test_a():\n" })).toContain("fewer tests");
});

test("a file that cannot be read after the change is refused", async () => {
  expect(await findForbiddenChange([{ path: "a.ts", mode: "100644" }], async () => "", { readFile: async () => undefined })).toContain("a.ts cannot be read");
});

test("any other job may change no package file, and the other rules still apply to a package job", async () => {
  expect(await check(debtJob, [both[0]!])).toContain("only a package job may change a package file");
  expect(await check(undefined, [both[1]!])).toContain("only a package job");
  expect(await check(packageJob, [...both, { path: ".github/workflows/ci.yml", mode: "100644" }])).toContain("forbidden file");
  const sonar = await findForbiddenChange(both, async () => '+  "sonar": { "x": 1 }', { job: packageJob, readFile: async (_path, side) => (side === "old" ? BEFORE : manifest({ "left-pad": "^1.3.0", lodash: "^4.0.0" })) });
  expect(sonar).toContain("SonarQube");
});
