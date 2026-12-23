import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import type { AskAgent } from "../src/agent.ts";
import { findForbiddenChange } from "../src/change-policy.ts";
import { createContainerFolders } from "../src/container-folder.ts";
import { createTestRunner } from "../src/container-tests.ts";
import { dependencyInstructions, scoutDependencies } from "../src/dependency-scout.ts";
import type { Container, ContainerCommand } from "../src/docker.ts";
import type { Git } from "../src/git.ts";
import { createGitHub, GitHubRefusal } from "../src/github.ts";
import { isPackageChange, packageKey, type Job, type PackageUpdate } from "../src/job.ts";
import { changeLine, createLockfileMaker } from "../src/lockfile.ts";
import type { ProgramRun } from "../src/program.ts";
import { describeProject, findParts, findProject, fitsName, fitsPath, isCovered, NPM_PROJECT, programsOf, testsOf, type Part, type Project } from "../src/project.ts";
import { isSameWork, isNewer } from "../src/rebuild.ts";
import { fill, isSafeName, isSafeVersion, matchLine, readEntries, splitJson, stepOf } from "../src/recipe-reader.ts";
import { chooseRelease } from "../src/recipe-scout.ts";
import { BUILT_IN, possibleNames, problemsInRecipes, recipesWith, type Recipe } from "../src/recipes.ts";
import type { Settings } from "../src/settings.ts";
import { SetupError } from "../src/setup-error.ts";
import { describeChange } from "../src/sentences.ts";
import { simplify } from "../src/simple-words.ts";
import type { StepLogEntry } from "../src/step-log.ts";
import { TemporaryProblem } from "../src/temporary-problem.ts";
import { createTestRecords } from "../src/test-record.ts";
import { countDisabledTests, countTests, findNewHiding, isTestFile } from "../src/test-words.ts";
import { fastClock } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";

const NOW = Date.parse("2026-12-21T18:00:00Z");
const daysAgo = (days: number): string => new Date(NOW - days * 24 * 60 * 60_000).toISOString();
const partOf = (id: string, folder = "", changes: Partial<Recipe> = {}): Part => ({ id, folder, recipe: { ...BUILT_IN[id]!, ...changes } });
const projectOf = (...parts: Part[]): Project => ({ languages: parts.map(({ recipe }) => recipe.languages[0]!), hasNpm: false, parts, withoutPackages: [], leftAlone: [] });

const SETTINGS = { githubRepo: "owner/target", containerName: "box", containerProjectFolder: "/work", testCommands: [], languages: [], recipes: {} } as unknown as Settings;

type Answer = Partial<ProgramRun> | ((call: ContainerCommand) => Partial<ProgramRun>);

/** A container that answers by the start of a command. What is not named passes without output. */
function box(answers: Record<string, Answer> = {}) {
  const calls: ContainerCommand[] = [];
  const container: Container = {
    startedAt: async () => "start",
    async exec(call) {
      calls.push(call);
      const line = call.command[0] === "sh" ? call.command.slice(3).join(" ") : call.command.join(" ");
      const found = Object.entries(answers).find(([start]) => line.startsWith(start))?.[1] ?? {};
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...(typeof found === "function" ? found(call) : found) };
    },
  };
  const lines = () => calls.filter(({ command }) => command[0] !== "sh").map(({ command }) => command.join(" "));
  return { container, calls, lines };
}

/** A repo whose every commit holds these files. */
const gitWith = (files: Record<string, string>): Git => async (args) => {
  if (args.includes("ls-tree")) {
    return Object.keys(files).map((file) => `100644 blob 1\t${file}\0`).join("");
  }
  const file = args.at(-1)!.slice(args.at(-1)!.indexOf(":") + 1);
  if (args.includes("cat-file") && files[file] === undefined) {
    throw new Error("no such file");
  }
  return args.includes("cat-file") ? files[file]! : "";
};

function stubRegistry(answers: Record<string, unknown>) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: URL) => {
    asked.push(String(url));
    const found = answers[String(url)];
    return found === undefined ? new Response("", { status: 404 }) : new Response(typeof found === "string" ? found : JSON.stringify(found));
  });
  onTestFinished(() => void vi.unstubAllGlobals());
  return asked;
}

test("the account and the files of a branch are read from GitHub", async () => {
  const answers = [{ login: "owner", id: 7, name: null }, { tree: [{ path: "a", type: "tree" }, { path: "a/go.mod", type: "blob" }] }];
  const asked: string[] = [];
  const github = createGitHub({
    gh: async (args) => {
      asked.push(args.at(-1)!);
      return { exitCode: 0, stdout: JSON.stringify(answers.shift()), stderr: "", timedOut: false };
    }, repo: "owner/target", waitSeconds: 1,
  });
  expect(await github.account()).toEqual({ login: "owner", id: 7, name: null });
  expect(await github.filesOf("a b")).toEqual(["a/go.mod"]);
  expect(asked).toEqual(["user", "repos/owner/target/git/trees/a%20b?recursive=1"]);
});

describe("GitHub's list of languages", () => {
  const ask = (run: Partial<ProgramRun>) => createGitHub({
    gh: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, ...run }), repo: "owner/target", waitSeconds: 1,
  }).languages();

  test("is read as it is, also when it is empty", async () => {
    expect(await ask({ stdout: '{"TypeScript": 377278, "Python": 56112, "Dockerfile": 1586}' })).toEqual({ TypeScript: 377_278, Python: 56_112, Dockerfile: 1_586 });
    expect(await ask({ stdout: "{}" })).toEqual({});
  });

  test("that is broken, missing or not allowed is told apart", async () => {
    await expect(ask({ stdout: "{" })).rejects.toThrow("not JSON");
    await expect(ask({ stdout: '["Python"]' })).rejects.toThrow("not an object");
    await expect(ask({ stdout: '{"Python": "many"}' })).rejects.toThrow("not a whole number");
    await expect(ask({ exitCode: 1, stderr: "gh: Not Found (HTTP 404)" })).rejects.toBeInstanceOf(GitHubRefusal);
    await expect(ask({ exitCode: 4, stderr: "gh auth login" })).rejects.toBeInstanceOf(SetupError);
    await expect(ask({ exitCode: 1, stderr: "HTTP 502" })).rejects.toBeInstanceOf(TemporaryProblem);
  });
});

describe("finding what a project is made of", () => {
  const find = (languages: Record<string, number> | Error, files: string[], settings: Partial<Settings> = {}, container = box().container) => findProject({
    settings: { ...SETTINGS, ...settings }, container, files: async () => files,
    languages: async () => {
      if (languages instanceof Error) {
        throw languages;
      }
      return languages;
    },
  });

  test("several languages, one without package files, and files in subfolders, but not in installed packages", async () => {
    const project = await find({ TypeScript: 9, Python: 1, Go: 1, Dockerfile: 1 }, [
      "package.json", "web/package.json", "backend/requirements.txt", "node_modules/x/requirements.txt", "backend/venv/requirements.txt", "main.go",
    ], { testCommands: [["npm", "test"]] });
    expect(project).toMatchObject({ hasNpm: true, withoutPackages: ["Go"], leftAlone: ["web/package.json"] });
    expect(project.parts.map(({ id, folder }) => [id, folder])).toEqual([["python", "backend"]]);
    expect(describeProject(project)).toContain("Package tools: npm, pip in backend. No package file was found for Go, so it gets no package updates.");
    expect(describeProject(project)).toContain('under "recipes", "python", "covers"');
  });

  test("an npm project stays as it was: nothing else is read and nothing is looked for in the container", async () => {
    const { container, calls } = box();
    const files = vi.fn(async () => []);
    const project = await findProject({ settings: { ...SETTINGS, testCommands: [["jest"]] }, container, files, languages: async () => ({ TypeScript: 1, CSS: 1 }) });
    expect(project).toEqual({ ...NPM_PROJECT, languages: ["TypeScript", "CSS"] });
    expect([files.mock.calls, calls]).toEqual([[], []]);
  });

  test("the settings are used instead of GitHub's answer", async () => {
    const project = await find(new Error("GitHub must not be asked"), ["requirements.txt"], { languages: ["python"] });
    expect(project.parts.map(({ id }) => id)).toEqual(["python"]);
  });

  test("a private repo that may be read is like any other, and one that may not names both reasons", async () => {
    expect((await find({ Python: 1 }, ["requirements.txt"])).hasNpm).toBe(false);
    await expect(find(new GitHubRefusal("gh: Not Found (HTTP 404)"), [])).rejects.toThrow(/Either the name is wrong, or it is a private repository.*sign in to GitHub/);
    await expect(find(new SetupError("The GitHub CLI is not signed in."), [])).rejects.toThrow("not signed in");
  });

  test("without a test command, or with a tool missing in the container, nothing starts", async () => {
    await expect(find({ "C++": 1 }, ["main.cpp"])).rejects.toThrow('Name its test commands as "testCommands"');
    await expect(find({}, [])).rejects.toBeInstanceOf(SetupError);
    const { container, calls } = box({ "nightshift-find go": { exitCode: 127 } });
    await expect(find({ Go: 1 }, ["go.mod"], {}, container)).rejects.toThrow("The container box has no go, which this project needs");
    expect(calls[0]!.command.slice(-1)).toEqual(["go"]);
    await expect(find({ TypeScript: 1, Go: 1 }, ["package.json", "go.mod"], { containerProjectFolder: "" })).rejects.toThrow('"containerProjectFolder"');
  });

  test("a recipe that treats subfolders as one project is used once", () => {
    const { parts } = findParts(["Rust", "Python", "Kotlin"], BUILT_IN, ["Cargo.toml", "crates/a/Cargo.toml", "a/requirements.txt", "a/b/requirements.txt", "app/build.gradle.kts"]);
    expect(parts.map(({ id, folder }) => [id, folder])).toEqual([["python", "a"], ["python", "a/b"], ["rust", ""], ["gradle", "app"]]);
    expect(testsOf({ parts: parts.slice(0, 1) }, [])).toEqual([{ command: ["python", "-m", "pytest"], folder: "a" }]);
    expect(programsOf({ parts: parts.slice(0, 1) }, [["vendor/bin/x"], ["make"]])).toEqual(["python", "make"]);
  });
});

describe("recipes in the settings", () => {
  test("may change a built-in one or add another language", () => {
    const elixir = { languages: ["Elixir"], tool: "Mix", files: ["mix.exs", "mix.lock"], test: ["mix", "test"] };
    expect(problemsInRecipes({ python: { covers: ["app/**"], test: ["tox"] }, elixir })).toEqual([]);
    const recipes = recipesWith({ python: { covers: ["app/**"] }, elixir });
    expect(recipes["python"]).toMatchObject({ covers: ["app/**"], files: ["requirements.txt"] });
    expect(findParts(["Elixir"], recipes, ["mix.exs"]).parts[0]).toMatchObject({ id: "elixir", recipe: { install: [], covers: [] } });
    expect(possibleNames(recipes)).toEqual(expect.arrayContaining(["elixir", "typescript", "c#", "csharp"]));
  });

  test.each<[string, unknown, string]>([
    ["no object", [], "must be an object"],
    ["npm", { npm: {} }, "other than npm"],
    ["a missing field", { elixir: { languages: ["Elixir"], tool: "Mix", files: ["mix.exs"] } }, 'the recipe "elixir" needs "test"'],
    ["an unknown field", { python: { shell: "rm" } }, "which is no field of a recipe"],
    ["a command as one text", { python: { test: "pytest -q" } }, "must be a command as a list of words"],
    ["a file with a folder", { python: { files: ["../x"] } }, "file names without folders"],
    ["an address that is not safe", { python: { releases: { address: "http://x/{name}", as: "json", version: "" } } }, "starts with https://"],
    ["an update without anything", { python: { update: {} } }, '"commands", or a "file"'],
    ["a listing without a reader", { python: { list: { command: ["cat"] } } }, "how to read its output"],
  ])("%s is refused", (_name, value, text) => {
    expect(problemsInRecipes(value).join("\n")).toContain(text);
  });

  test("every built-in recipe is one that the settings could hold", () => {
    expect(problemsInRecipes(BUILT_IN)).toEqual([]);
  });
});

describe("reading the output of the tools", () => {
  const listed = (id: string, text: string) => readEntries(text, BUILT_IN[id]!.list!).entries;

  test("each recipe reads its own form", () => {
    expect(readEntries("# tools\nrequests==2.31.0\nflask>=2\n\n-r more.txt\n", BUILT_IN["python"]!.list!)).toEqual({ entries: [{ name: "requests", version: "2.31.0" }], others: 2, refused: 0 });
    const go = [{ Path: "example.com/own", Main: true }, { Path: "github.com/a/b", Version: "v1.2.0", Update: { Version: "v1.3.0", Time: daysAgo(9) } }, { Path: "github.com/c/d", Version: "v1.0.0", Indirect: true }];
    expect(listed("go", go.map((one) => JSON.stringify(one, null, 2)).join("\n"))).toEqual([{ name: "github.com/a/b", version: "1.2.0", to: "1.3.0", date: daysAgo(9) }]);
    expect(listed("rust", "app v0.1.0 (/work/app)\nserde v1.0.1\nserde_derive v1.0.2 (proc-macro)\n[dev-dependencies]\nrand v0.8.5 (*)\n")).toEqual([
      { name: "serde", version: "1.0.1" }, { name: "serde_derive", version: "1.0.2" }, { name: "rand", version: "0.8.5" },
    ]);
    expect(listed("php", JSON.stringify({ locked: [{ name: "monolog/monolog", version: "v3.1.0" }] }))).toEqual([{ name: "monolog/monolog", version: "3.1.0" }]);
    expect(listed("ruby", "\nrails (newest 7.1.2, installed 7.0.1, requested ~> 7.0)\nrake (newest 13.1, installed 13.0)\n")).toEqual([{ name: "rails", version: "7.0.1" }, { name: "rake", version: "13.0" }]);
    expect(readEntries("GEM\n  specs:\n    rails (7.0.1)\n      rake (>= 1)\n", BUILT_IN["ruby"]!.inUse!).entries).toEqual([{ name: "rails", version: "7.0.1" }]);
    expect(listed("csharp", JSON.stringify({ projects: [{ frameworks: [{ topLevelPackages: [{ id: "Serilog", requestedVersion: "2.0.0", resolvedVersion: "2.0.1" }] }] }, {}] }))).toEqual([{ name: "Serilog", version: "2.0.1" }]);
  });

  test("the answers of the registries", () => {
    const released = (id: string, value: unknown) => readEntries(JSON.stringify(value), BUILT_IN[id]!.releases!, "x").entries.map(({ version, date }) => [version, date]);
    expect(released("python", { releases: { "1.0.0": [{ upload_time_iso_8601: daysAgo(30), yanked: false }], "1.1.0": [{ upload_time_iso_8601: daysAgo(20), yanked: true }], "1.2.0": [] } }))
      .toEqual([["1.0.0", daysAgo(30)], ["1.2.0", undefined]]);
    expect(released("rust", { versions: [{ num: "1.0.1", created_at: daysAgo(3), yanked: false }, { num: "1.0.2", created_at: daysAgo(1), yanked: true }] })).toEqual([["1.0.1", daysAgo(3)]]);
    expect(released("php", { packages: { "a/b": [{ version: "2.0.0", time: daysAgo(8) }, { version: "1.0.0" }] } })).toEqual([["2.0.0", daysAgo(8)], ["1.0.0", undefined]]);
    expect(released("ruby", [{ number: "1.0.0", created_at: daysAgo(4), prerelease: false }, { number: "2.0.0.rc1", created_at: daysAgo(2), prerelease: true }])).toEqual([["1.0.0", daysAgo(4)]]);
    expect(released("csharp", { items: [{ items: [{ catalogEntry: { version: "3.0.0", published: daysAgo(9), listed: true } }, { catalogEntry: { version: "3.0.1", published: daysAgo(9), listed: false } }] }, { "@id": "a page of its own" }] }))
      .toEqual([["3.0.0", daysAgo(9)]]);
  });

  test("broken and empty output, and hostile names and versions", () => {
    expect(() => listed("php", "Fatal error")).toThrow("not JSON");
    expect(() => listed("go", '{"Path": ')).toThrow("not JSON");
    expect(listed("go", "")).toEqual([]);
    expect(listed("php", "{}")).toEqual([]);
    expect(readEntries('{"locked": [{"name": "--global", "version": "1.0.0"}, {"name": "a/../b", "version": "1.0.0"}, {"name": "ok", "version": "$(rm)"}, {"name": 5}]}', BUILT_IN["php"]!.list!))
      .toEqual({ entries: [], others: 0, refused: 3 });
    expect(["-x", "a b", "a;b", "a//b", "../a", "a\nb", "", "x".repeat(300), "a%2f"].filter(isSafeName)).toEqual([]);
    expect(["requests", "@scope/a", "github.com/a/b", "org.x:lib"].every(isSafeName)).toBe(true);
    expect(["-1", "1 2", "1;2", "../1"].filter(isSafeVersion)).toEqual([]);
  });

  test("lines, JSON values and the words of a command", () => {
    expect(matchLine("{name}=={version}", "a==1")).toEqual({ name: "a", version: "1" });
    expect(matchLine("{name} ({version})", "a (1) more")).toBeUndefined();
    expect(matchLine("x{rest}", "y")).toBeUndefined();
    expect(splitJson('{"a": "}\\""}\n[1] ')).toEqual(['{"a": "}\\""}', "\n[1]"]);
    expect(fill(["get", "{name}@v{version}", "{other}"], { name: "a b", version: "1" })).toEqual(["get", "a b@v1", "{other}"]);
  });

  test("a step is only small if both versions are three plain numbers", () => {
    expect([stepOf("1.2.3", "1.2.4"), stepOf("1.2.3", "1.3.0"), stepOf("0.1.0", "0.2.0"), stepOf("2.0", "2.1"), stepOf("1.0.0.1", "1.0.0.2")]).toEqual(["patch", "minor", "major", "major", "major"]);
    expect([stepOf("2.1", "2.0"), stepOf("1.0.0", "1.0.0"), stepOf("1.0.0", "2.0.0-rc1"), stepOf("main", "1.0.0")]).toEqual([undefined, undefined, undefined, undefined]);
  });

  test("the newest small release that is old enough comes first, and an uncertain date waits", () => {
    const now = new Date(NOW);
    const choose = (...releases: [string, number?][]) => chooseRelease("1.0.0", releases.map(([version, days]) => ({ version, ...(days === undefined ? {} : { date: daysAgo(days) }) })), now);
    expect(choose(["2.0.0", 90], ["1.1.0", 9], ["1.0.5", 30], ["1.2.0", 2])).toMatchObject({ to: "1.1.0", level: "minor" });
    expect(choose(["1.2.0", 2], ["2.0.0", 90])).toMatchObject({ to: "1.2.0", releasedAt: daysAgo(2) });
    expect(choose(["2.0.0", 90], ["3.0.0", 1])).toMatchObject({ to: "2.0.0", level: "major" });
    expect(choose(["1.1.0"])).toMatchObject({ to: "1.1.0", releasedAt: null });
    expect(choose(["0.9.0", 9])).toBeUndefined();
  });

  test("file patterns", () => {
    expect([fitsName("*.csproj", "App.csproj"), fitsName("a*b*c", "a-b-c"), fitsName("a*a", "a"), fitsName("x", "y")]).toEqual([true, true, false, false]);
    expect([fitsPath("app/**", "app/a/b.py"), fitsPath("app/**", "tests/a.py"), fitsPath("**/*.py", "a.py"), fitsPath("*.py", "a/b.py")]).toEqual([true, false, true, false]);
    expect(fitsPath(Array.from({ length: 30 }, () => "**").join("/"), Array.from({ length: 200 }, () => "a").join("/"))).toBe(true);
  });
});

describe("the dependency scout", () => {
  const scoutWith = async (project: Project, answers: Record<string, Answer>, registry: Record<string, unknown> = {}) => {
    const root = await temporaryDirectory();
    const asked = stubRegistry(registry);
    const { container, lines } = box(answers);
    const entries: StepLogEntry[] = [];
    const ask: AskAgent = async (input) => {
      const { updates } = JSON.parse(input) as { updates: { id: string }[] };
      return JSON.stringify({ decisions: updates.map(({ id }) => ({ id, verdict: "safe", reason: "Small." })) });
    };
    const result = await scoutDependencies({
      container, folders: createContainerFolders(container, root), git: gitWith({}), targetRepo: root, projectFolder: "", installTimeLimitSeconds: 60, base: { commit: "c", files: new Map() }, ask,
      log: { write: async (entry) => void entries.push(entry) }, clock: fastClock(NOW), project,
    });
    return { ...result, asked, lines: lines(), entries };
  };
  const pypi = (name: string, releases: Record<string, number>) =>
    [`https://pypi.org/pypi/${name}/json`, { releases: Object.fromEntries(Object.entries(releases).map(([version, days]) => [version, [{ upload_time_iso_8601: daysAgo(days) }]])) }] as const;
  const PIP = { "cat -- requirements.txt": { stdout: "requests==2.31.0\nyoung==1.0.0\nbig==1.0.0\nlost==1.0.0\n" } };
  const REGISTRY = Object.fromEntries([pypi("requests", { "2.31.0": 90, "2.32.0": 20 }), pypi("young", { "1.0.1": 2 }), pypi("big", { "2.0.0": 60 })]);

  test("one job for each update, major ones and all without known tests wait for a person", async () => {
    const { jobs, skipped, asked, lines } = await scoutWith(projectOf(partOf("python", "backend")), PIP, REGISTRY);
    expect(jobs.map(({ title, mayMergeAlone }) => [title, mayMergeAlone])).toEqual([["Update requests from 2.31.0 to 2.32.0", false], ["Update big from 1.0.0 to 2.0.0", false]]);
    expect(jobs[0]!.package).toMatchObject({ level: "minor", vulnerability: null, place: { recipe: "python", tool: "pip", folder: "backend" } });
    expect(jobs[0]!.instructions).not.toContain("npm");
    expect(skipped.map(({ name, reason }) => [name, simplify(reason, "left out")])).toEqual([
      ["lost", expect.stringContaining("The online list of packages")], ["young", expect.stringContaining("too new")],
    ]);
    expect(asked).toContain("https://pypi.org/pypi/requests/json");
    expect(lines).toEqual(["cat -- requirements.txt"]);
  });

  test("a small update may be merged alone once the settings name what the tests cover", async () => {
    const { jobs } = await scoutWith(projectOf(partOf("python", "", { covers: ["app/**"] })), PIP, REGISTRY);
    expect(jobs.map(({ mayMergeAlone }) => mayMergeAlone)).toEqual([true, false]);
  });

  test("a recipe from the settings works like a built-in one", async () => {
    const recipe = recipesWith({ elixir: {
      languages: ["Elixir"], tool: "Mix", files: ["mix.exs"], test: ["mix", "test"], list: { command: ["mix", "list"], as: "lines", lines: ["{name} {version} {to}"] }, update: { commands: [["mix", "up", "{name}"]] },
    } })["elixir"]!;
    const { jobs, skipped } = await scoutWith(projectOf({ id: "elixir", folder: "", recipe }), { "mix list": { stdout: "jason 1.0.0 1.1.0\n" } });
    expect(jobs).toEqual([]);
    // Nothing says how old it is.
    expect(skipped).toMatchObject([{ name: "jason", reason: expect.stringContaining("its release date is unknown") as string }]);
  });

  test("a tool that fails leaves its part out, and the others go on", async () => {
    const { jobs, skipped, entries } = await scoutWith(projectOf(partOf("php"), partOf("python")), { ...PIP, "composer show": { exitCode: 2, stderr: "broken" } }, REGISTRY);
    expect(jobs).toHaveLength(2);
    expect(skipped[0]).toMatchObject({ isWholePlace: true, place: { recipe: "php" } });
    expect(entries.some(({ event, detail }) => event === "failed" && detail?.includes("broken"))).toBe(true);
  });

  test("Maven and Gradle projects get tests but no updates, and the agent hears the right names", async () => {
    const { jobs, skipped, lines } = await scoutWith(projectOf(partOf("maven")), {});
    expect([jobs, skipped, lines]).toEqual([[], [], []]);
    expect(dependencyInstructions(projectOf(partOf("python")))).toContain("made with pip");
    expect(dependencyInstructions(projectOf(partOf("python")))).not.toContain("npm");
    expect(dependencyInstructions()).toContain("npm package updates");
  });
});

const update = (id: string, name: string, from: string, to: string, folder = ""): PackageUpdate =>
  ({ kind: "update", name, from, to, range: from, level: "minor", vulnerability: null, releasedAt: daysAgo(9), place: { recipe: id, tool: BUILT_IN[id]!.tool, folder } });
const jobFor = (change: PackageUpdate): Job => ({ id: "deps-x", title: "Update", instructions: "Do it.", package: change });

describe("making an update", () => {
  const make = async (part: Part, change: PackageUpdate, files: Record<string, string>, answers: Record<string, Answer> = {}) => {
    const root = await temporaryDirectory();
    const worktreePath = path.join(root, "worktree");
    await mkdir(path.join(worktreePath, part.folder), { recursive: true });
    const { container, lines, calls } = box(answers);
    const maker = createLockfileMaker({ folders: createContainerFolders(container, root), git: gitWith(files), targetRepo: root, installTimeLimitSeconds: 60, project: projectOf(part) });
    const result = await maker.make({ job: jobFor(change), worktreePath, resetTo: "c" });
    return { result, lines: lines(), calls, read: (name: string) => readFile(path.join(worktreePath, name), "utf8") };
  };

  test("pip changes exactly one line, and nothing runs in the container", async () => {
    const files = { "backend/requirements.txt": "# keep\r\nrequests==2.31.0\r\nflask==2.0.0\r\n" };
    const { result, read, lines } = await make(partOf("python", "backend"), update("python", "requests", "2.31.0", "2.32.0", "backend"), files);
    expect(result).toMatchObject({ made: true });
    expect(await read("backend/requirements.txt")).toBe("# keep\r\nrequests==2.32.0\r\nflask==2.0.0\r\n");
    expect(lines).toEqual([]);
    expect(changeLine("a==1\na==1", "{name}=={version}", { name: "a", from: "1", to: "2" })).toEqual({ why: "more than one line asks for exactly this version of a" });
    expect((await make(partOf("python"), update("python", "gone", "1.0.0", "1.1.0"), { "requirements.txt": "x==1\n" })).result).toMatchObject({ made: false });
  });

  /** The checksums before and after, one answer for each call. */
  const sums = (...texts: string[]): Answer => () => ({ stdout: texts.shift() ?? "" });
  const GO_DONE = { "cat go.mod": {}, "go list": { stdout: JSON.stringify({ Path: "github.com/a/b", Version: "v1.3.0" }) } };

  test("a tool's own files come back, and the caches are the run's own", async () => {
    const { result, read, lines, calls } = await make(partOf("go"), update("go", "github.com/a/b", "1.2.0", "1.3.0"), { "go.mod": "old", "go.sum": "same" }, {
      find: sums("1  ./go.mod\n2  ./go.sum\n3  ./main.go\n", "9  ./go.mod\n2  ./go.sum\n3  ./main.go\n"), ...GO_DONE, "cat -- go.mod": { stdout: "new" },
    });
    expect(result).toMatchObject({ made: true });
    expect([await read("go.mod"), await read("go.sum")]).toEqual(["new", "same"]);
    expect(lines).toContain("go get github.com/a/b@v1.3.0");
    expect(calls.find(({ command }) => command[1] === "get")!.variables).toMatchObject({ GOPATH: "/tmp/nightshift-lock-deps-x/tmp/go", NIGHTSHIFT_JOB: "lock-deps-x" });
  });

  test.each<[string, string, string, Record<string, Answer>]>([
    ["another file changed", "9  ./go.mod\n7  ./main.go\n", "changed or removed more than the package files", GO_DONE],
    ["a package file is gone", "3  ./main.go\n", "changed or removed more", GO_DONE],
    ["another version was chosen", "9  ./go.mod\n3  ./main.go\n", "chose another version", { "go list": { stdout: JSON.stringify({ Path: "github.com/a/b", Version: "v1.4.0" }) } }],
    ["the tool fails", "", "could not be changed", { "go get": { exitCode: 1, stderr: "no" } }],
  ])("%s, so the job is refused", async (_name, after, reason, answers) => {
    const { result } = await make(partOf("go"), update("go", "github.com/a/b", "1.2.0", "1.3.0"), {}, { find: sums("1  ./go.mod\n3  ./main.go\n", after), ...answers });
    expect(result).toMatchObject({ made: false, reason: expect.stringContaining(reason) as string });
    expect(simplify((result as { reason: string }).reason, "change")).not.toContain("report.md");
  });

  test("what a tool writes into its build folders does not count, and a project without the recipe is refused", async () => {
    const { result } = await make(partOf("csharp"), update("csharp", "Serilog", "2.0.0", "2.1.0"), {}, {
      find: sums("1  ./App.csproj\n", "2  ./App.csproj\n5  ./obj/project.assets.json\n"), "dotnet list": { stdout: JSON.stringify({ projects: [{ frameworks: [{ topLevelPackages: [{ id: "Serilog", resolvedVersion: "2.1.0" }] }] }] }) },
    });
    expect(result).toMatchObject({ made: true });
    expect((await make(partOf("php"), update("go", "a", "1.0.0", "1.1.0"), {})).result).toMatchObject({ made: false });
  });
});

describe("the rules for other languages", () => {
  const part = partOf("python", "backend");
  const check = (job: Job | undefined, paths: string[], old: string | null = "old", mode = "100644") => findForbiddenChange(
    paths.map((file) => ({ path: file, mode })), async () => "", { ...(job === undefined ? {} : { job }), readFile: async (_path, side) => (side === "old" ? old ?? undefined : "new"), project: projectOf(part, partOf("go")) },
  );
  const job = jobFor(update("python", "requests", "2.31.0", "2.32.0", "backend"));

  test("package files change only in their own job", async () => {
    expect(await check(job, ["backend/requirements.txt", "backend/app.py"])).toBeUndefined();
    expect(await check(job, ["requirements.txt"])).toContain("may only change the package files of pip in backend");
    expect(await check(job, ["go.mod"])).toContain("may only change");
    expect(await check(job, ["package.json"])).toContain("may only change");
    expect(await check(undefined, ["go.sum"])).toContain("only a package job");
    expect(await check(job, ["backend/requirements.txt"], null)).toContain("was added");
    expect(await check(job, ["backend/requirements.txt"], "old", "000000")).toContain("was deleted");
    expect(await check(jobFor(update("ruby", "rake", "1.0.0", "1.1.0")), ["Gemfile"])).toContain("not known any more");
  });

  test.each([
    ["# noqa", "x = 1  # noqa"], ["# type: ignore", "x = 1  # type: ignore"], ["# nosec", "x = 1  # nosec"], ["@SuppressWarnings", '@SuppressWarnings("all")'],
    ["//nolint", "x := 1 //nolint:errcheck"], ["#[allow(...)]", "#[allow(dead_code)]"], ["rubocop:disable", "# rubocop:disable all"], ["#pragma warning disable", "#pragma warning disable CS1"],
  ])("%s hides a problem", (name, line) => {
    expect(findNewHiding("", line)).toBe(name);
  });

  test("switched off tests, their number and their files are known", () => {
    for (const text of ["@pytest.mark.skip", "@Disabled", 't.Skip("later")', "#[ignore]", '[Fact(Skip = "later")]', "$this->markTestSkipped()", 'xit "works" do']) {
      expect(countDisabledTests(text), text).toBeGreaterThan(0);
    }
    expect(countTests("func TestA(t *testing.T) {}\n@Test\n#[test]\n[Fact]\npublic function testB()\nit \"works\" do")).toBe(6);
    expect(["a_test.go", "src/test/java/A.java", "CartTest.php", "cart_spec.rb", "CartTests.cs", "tests/api.rs"].every(isTestFile)).toBe(true);
    expect(["contest.go", "src/main/java/A.java", "latest.php", "src/tests.ts"].some(isTestFile)).toBe(false);
  });

  test("the same name in two package tools is not the same work", () => {
    const [pip, npm] = [job, jobFor({ ...update("python", "requests", "2.31.0", "2.32.0"), place: undefined } as unknown as PackageUpdate)];
    expect(isSameWork(pip, npm, false)).toBe(false);
    expect(isSameWork(pip, jobFor(update("python", "requests", "2.31.0", "2.33.0", "backend")), false)).toBe(true);
    expect(isNewer(jobFor(update("python", "x", "1.0", "1.2")), jobFor(update("python", "x", "1.0", "1.1")))).toBe(true);
    expect(packageKey({ name: "x" })).toBe("x");
    expect(isPackageChange(job.package)).toBe(true);
    expect(isPackageChange({ ...job.package, place: { recipe: "python", tool: "pip", folder: "../x" } })).toBe(false);
    expect(describeChange(job).why).toContain("was not checked");
  });

  test("only files that the settings name count as covered", () => {
    const project = projectOf(partOf("python", "", { covers: ["app/**"] }));
    expect([isCovered(project, "app/a.py"), isCovered(project, "tools/a.py"), isCovered(project, "app.ts"), isCovered(NPM_PROJECT, "app.ts")]).toEqual([true, false, false, true]);
  });
});

test("the tests of another language install their packages in the run's own folder and never need node_modules", async () => {
  const root = await temporaryDirectory();
  await writeFile(path.join(root, "x"), "");
  const { container, calls, lines } = box({ "python -m pytest": { exitCode: 1, stdout: "1 failed" } });
  const runner = createTestRunner({
    container, git: gitWith({ "requirements.txt": "" }), targetRepo: root, projectFolder: "/work", commands: [], timeLimitSeconds: 60, installTimeLimitSeconds: 60, temporaryFolder: root,
    records: createTestRecords(path.join(root, "tests")), log: { write: async () => {} }, project: projectOf(partOf("python", "backend")),
    changes: { files: async () => [{ path: "backend/app.py", mode: "100644", oldMode: "100644" }], forbidden: async () => undefined } as never,
  });
  const change = { job: { id: "debt-1", title: "Fix", instructions: "Fix it." }, worktreePath: "", baseCommit: "a", commit: "b", checks: {} };
  expect(await runner.run(change, 1)).toMatchObject({ passed: false, reason: expect.stringContaining("1 failed") as string });
  expect(lines()).toEqual([BUILT_IN["python"]!.install.join(" "), "python -m pytest"]);
  expect(calls.find(({ command }) => command[0] === "python")).toMatchObject({
    folder: "/tmp/nightshift-debt-1/repo/backend", variables: { PIP_CACHE_DIR: "/tmp/nightshift-debt-1/tmp/pip", PYTHONUSERBASE: "/tmp/nightshift-debt-1/tmp/python" },
  });
  expect(calls.find(({ command }) => command[3] === "nightshift-prepare")!.command.slice(-2)).toEqual(["", "copy"]);
});
