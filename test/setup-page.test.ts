import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { GitHubRefusal, type RepoFacts } from "../src/github.ts";
import type { Git } from "../src/git.ts";
import { findProgram } from "../src/programs.ts";
import { assertNotMoving, canLeave, changeProject, finishMove, projectFolder } from "../src/projects.ts";
import { readRepoName } from "../src/repo-name.ts";
import type { CheckTools } from "../src/setup-check.ts";
import { createSetup, whyNoSetup } from "../src/setup.ts";
import { SetupError } from "../src/setup-error.ts";
import { lockState } from "../src/state-lock.ts";
import { setUpApp } from "./app-setup.ts";
import { temporaryDirectory } from "./helpers.ts";

/** The world as the check sees it. A test changes it at any time. */
function createWorld() {
  return {
    isSignedIn: true, isGitHubAway: false, facts: { name: "owner/shop", isArchived: false, canPush: true, defaultBranch: "main", isPrivate: false } as RepoFacts | undefined,
    languages: { Python: 10 } as Record<string, number>, files: ["requirements.txt"], sonar: "found" as "found" | "none" | "new" | "private", containers: ["box", "other"], hasDocker: true,
    missing: [] as string[], packages: "/work", programs: true, download: "works" as "works" | "fails", origins: {} as Record<string, string>, asked: [] as string[],
  };
}
type World = ReturnType<typeof createWorld>;

const EXAMPLE = { targetRepo: "C:\\path", testCommands: [["jest"]], containerProjectFolder: "/path", maxShiftUsd: 10, autoMerge: true, languages: [], recipes: {}, model: "m" };

async function setUpSetup({ settings, isIdle = true, ...changes }: Partial<World> & { settings?: object; isIdle?: boolean } = {}) {
  const world = Object.assign(createWorld(), changes);
  const outer = await temporaryDirectory();
  let beforeLoad = async (): Promise<void> => {};
  const git: Git = async (args, { cwd }) => {
    world.asked.push(`git ${args[0]}`);
    if (args[0] === "clone") {
      const folder = args.at(-1)!;
      await mkdir(folder, { recursive: true });
      if (world.download === "fails") {
        throw new Error("git clone failed: early EOF");
      }
      world.origins[folder.replace(/\.download$/, "")] = args.at(-2)!;
      expect(args.join(" ")).not.toMatch(/token|password/i);
      return "";
    }
    if (world.origins[cwd] === undefined) {
      throw new Error("not a git repository");
    }
    return args[0] === "rev-parse" ? cwd : world.origins[cwd]!;
  };
  const tools: CheckTools = {
    find: async (setting) => (world.programs ? `C:\\tools\\${setting}.exe` : undefined),
    github: (_gh, repo) => ({
      async account() {
        world.asked.push(`github ${repo}`);
        if (!world.isSignedIn) {
          throw new SetupError("The GitHub CLI is not signed in.");
        }
        if (world.isGitHubAway) {
          throw new Error("no answer");
        }
        return { login: "owner", id: 7, name: "O. Wner" };
      },
      async facts() {
        if (world.facts === undefined) {
          throw new GitHubRefusal("gh: Not Found (HTTP 404)");
        }
        return { ...world.facts, name: world.facts.name === "owner/shop" ? repo : world.facts.name };
      },
      languages: async () => world.languages, filesOf: async () => world.files,
    }),
    docker: () => async (args) => {
      const answer = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: "", timedOut: false });
      if (args[0] === "ps") {
        return answer(`${world.containers.join("\n")}\n--bad\n`, world.hasDocker ? 0 : 1);
      }
      const program = args.at(-1)!;
      return args.includes("nightshift-find") ? answer("", world.missing.includes(program) ? 127 : 0) : answer(`${world.packages}\n`, world.packages === "" ? 1 : 0);
    },
    sonar: (key) => ({
      async latestAnalysis() {
        world.asked.push(`sonar ${key}`);
        if (world.sonar === "none" || world.sonar === "private") {
          throw new SetupError(world.sonar === "none" ? "SonarQube cannot find the project (404)." : "SonarQube does not allow this (403): x");
        }
        return world.sonar === "new" ? undefined : { key: "1", commit: "c" };
      },
    }),
  };
  const app = await setUpApp({
    lines: [[0, {}]], settingsText: settings === undefined ? "" : JSON.stringify(settings),
    options: ({ root, settingsFile, time }) => {
      const exampleFile = path.join(root, "example.json");
      return {
        setup: ({ forget, read, holdLooks }) => createSetup({
          root, settingsFile, exampleFile, tools, git: () => git, holdLooks, processes: { start: async ({ node, args }) => void world.asked.push([node, ...args].join(" ")) }, lock: lockState, now: () => new Date(time.now), forget, read,
          async loadSettings(file) {
            expect(JSON.parse(await readFile(file, "utf8"))).toHaveProperty("githubRepo");
            await beforeLoad();
          },
        }),
      };
    },
  });
  const { root, settingsFile, stateFolder, press, blocks, time } = app;
  await writeFile(path.join(root, "example.json"), JSON.stringify(EXAMPLE));
  if (settings === undefined) {
    await expect.poll(async () => (await blocks()).get("now")).toBeDefined();
    await rm(settingsFile);
    await rm(stateFolder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    time.now += 1_500;
  }
  if (!isIdle) {
    const lock = await lockState(stateFolder);
    onTestFinished(() => lock.release());
  }
  const { port } = app;
  /** The folders next to the app's own one, which is a new one for each test. */
  const folder = (name: string) => path.join(path.dirname(root), name);
  const values = (repo: string, more: object = {}) => ({ repo, sonar: "", container: "box", ...more });
  const check = async (repo: string, more: object = {}) => {
    time.now += 1_500;
    const { reply } = await press("setup-check", values(repo, more));
    return { said: reply.said!, page: await blocks("setup") };
  };
  const save = async (repo: string, more: object = {}) => (await press("setup-save", values(repo, more))).reply;
  const read = async () => JSON.parse(await readFile(settingsFile, "utf8")) as Record<string, unknown>;
  return { ...app, world, outer, port, folder, check, save, read, onLoad: (work: () => Promise<void>) => { beforeLoad = work; } };
}

let number = 0;
/** A repository of its own for each test, because the downloads go next to the app's folder. */
function newRepo(): string {
  number += 1;
  return `owner/shop-${process.pid}-${Date.now()}-${number}`;
}

test("names and links of a repository are read, and nothing else", () => {
  for (const given of ["owner/shop", " owner/shop ", "https://github.com/owner/shop", "https://github.com/owner/shop.git", "github.com/owner/shop/tree/main", "https://www.github.com/owner/shop?tab=x#y"]) {
    expect(readRepoName(given), given).toBe("owner/shop");
  }
  for (const given of [
    "", "shop", "owner/", "a/b/c", "--upload-pack=x/y", "owner/..", "owner/shop.", "owner/a b", "../x", "owner/$(calc)", "http://github.com/owner/shop", "https://github.com.evil.com/owner/shop", "https://github.com@evil.com/owner/shop",
    "https://user:pass@github.com/owner/shop", "file:///C:/x/y", "https://github.com:8080/a/b", "C:\\x\\y", "owner/<script>", "https://",
  ]) {
    expect(readRepoName(given), given).toBeUndefined();
  }
});

describe("the check", () => {
  test("the page opens by itself without a settings file, and a good public repository can be saved", async () => {
    const { get, check, blocks } = await setUpSetup();
    expect(await get("/")).toMatchObject({ status: 302, headers: { location: "/setup" } });
    expect((await blocks("setup")).get("save")).toContain(" disabled>Save");
    const { said, page } = await check("https://github.com/owner/shop");
    expect(said).toBe("Everything is fine. You can save it now.");
    const lines = page.get("lines")!;
    for (const text of ["Signed in as owner.", "owner/shop exists, and owner may change it.", "Python.", "The project owner_shop was found.", "python -m pytest"]) {
      expect(lines).toContain(text);
    }
    expect(page.get("form")).toContain('value="owner_shop"');
    expect(page.get("form")).toContain('<option value="box" selected>box</option>');
    expect(page.get("form")).not.toContain("--bad");
    expect(page.get("save")).not.toContain("disabled");
    expect([...page.values()].join("")).not.toMatch(/type="password"/);
  });

  test("a private repository is fine too, and a new repository gets a new suggestion", async () => {
    const { check, world } = await setUpSetup();
    world.facts!.isPrivate = true;
    const { page } = await check("owner/shop");
    expect(page.get("lines")).toContain("owner/shop exists, is private, and owner may change it.");
    expect((await check("owner/next", { sonar: "owner_shop" })).page.get("lines")).toContain("owner_next was found");
    expect((await check("owner/next", { sonar: "my:key" })).page.get("lines")).toContain("my:key was found");
  });

  test.each<[string, Partial<World>, string]>([
    ["not found", { facts: undefined }, "Either the name is wrong, or it is private and owner may not open it."],
    ["not signed in", { isSignedIn: false }, "Nobody is signed in to GitHub."],
    ["GitHub away", { isGitHubAway: true }, "GitHub could not be reached."],
    ["no right to push", { facts: { name: "owner/shop", isArchived: false, canPush: false, defaultBranch: "main", isPrivate: false } }, "but owner may not change it. Make a fork"],
    ["archived", { facts: { name: "owner/shop", isArchived: true, canPush: true, defaultBranch: "main", isPrivate: false } }, "is archived"],
    ["no code", { languages: {} }, "holds no code yet"],
    ["no known tests", { languages: { "C++": 1 } }, "does not know how to test"],
    ["no SonarQube project", { sonar: "none" }, "There is no project with the key owner_shop."],
    ["no analysis", { sonar: "new" }, "has not looked at its code yet"],
    ["a private SonarQube project", { sonar: "private" }, "under the name SONAR_TOKEN"],
    ["no Docker", { hasDocker: false }, "Docker does not answer. Start Docker Desktop"],
    ["no container", { containers: [] }, "No container is running."],
    ["another container", { containers: ["a", "b"] }, "Choose one from the list"],
    ["a tool missing", { missing: ["python"] }, "box has no python"],
    ["no installed packages", { languages: { TypeScript: 1 }, packages: "" }, "does not hold the installed packages"],
    ["no programs", { programs: false }, "Not found on this computer: Git, the GitHub CLI, Docker, Tirion, Claude Code."],
  ])("%s is one line with what to do, and nothing can be saved", async (_name, world, text) => {
    const { check, save, settingsFile } = await setUpSetup(world);
    const { said, page } = await check("owner/shop");
    expect(said).toMatch(/missing\. The list says what to do\.$/);
    expect(page.get("lines")).toContain(text);
    expect(page.get("save")).toContain(" disabled>Save");
    expect((await save("owner/shop")).said).toContain("Press Check first.");
    expect(existsSync(settingsFile)).toBe(false);
  });

  test("another owner is refused, because a shift works only for the account that is signed in", async () => {
    const { check } = await setUpSetup();
    expect((await check("someone/shop")).page.get("lines")).toContain("belongs to someone, but you are signed in as owner");
  });

  test("a hostile name or link asks nobody, and a path or a command is no value", async () => {
    const { press, world } = await setUpSetup();
    for (const values of [
      { repo: "https://evil.example/owner/shop" }, { repo: "owner/shop;calc" }, { repo: "owner/shop", sonar: "a b" }, { repo: "owner/shop", container: "--privileged" }, { repo: "owner/shop", targetRepo: "C:\\" }, { repo: "owner/shop", autoMerge: "true" },
    ]) {
      expect((await press("setup-check", values)).status, JSON.stringify(values)).toBe(400);
    }
    expect(world.asked).toEqual([]);
  });

  test("the sign-in opens GitHub's own program in a window, and the page never asks for a secret", async () => {
    const { check, press, world } = await setUpSetup({ isSignedIn: false });
    expect((await check("owner/shop")).page.get("lines")).toContain("Sign in to GitHub</button>");
    expect((await press("setup-sign-in")).reply.said).toContain("A window for the sign-in opened.");
    expect(world.asked.at(-1)).toBe("C:\\tools\\ghExecutable.exe auth login --hostname github.com --git-protocol https --web");
  });
});

describe("saving", () => {
  test("the first time: downloads next to NightShift and writes good settings with merging off", async () => {
    const { check, save, read, folder, world, get } = await setUpSetup();
    const repo = newRepo();
    await check(repo);
    expect(await save(repo)).toEqual({ go: "/" });
    const target = folder(repo.replace("/", "_"));
    onTestFinished(() => rm(target, { recursive: true, force: true }));
    expect(await read()).toEqual({
      maxShiftUsd: 10, languages: [], recipes: {}, model: "m", autoMerge: false, targetRepo: target, worktreesFolder: `${target}-worktrees`, githubRepo: repo, baseBranch: "main", sonarProjectKey: repo.replace("/", "_"), containerName: "box",
      authorName: "O. Wner", authorEmail: "7+owner@users.noreply.github.com", ...Object.fromEntries(["git", "gh", "docker", "tirion", "claude"].map((name) => [`${name}Executable`, `C:\\tools\\${name}Executable.exe`])),
    });
    expect(world.asked.filter((one) => one.startsWith("github "))).toHaveLength(2);
    expect((await get("/")).status).toBe(200);
  });

  const settingsWith = (changes: object = {}) => ({ ...EXAMPLE, autoMerge: true, githubRepo: "owner/old", authorName: "Me", note: "mine", ...changes });

  test("another repository: the old notes and settings are put away whole, unknown settings stay, and coming back finds them again", async () => {
    const { check, save, read, folder, root, stateFolder, runsFolder, settingsFile } = await setUpSetup({ settings: settingsWith() });
    const before = await readFile(settingsFile, "utf8");
    // The app may write its list of all shifts at any time.
    const shiftsIn = async (folderOfRuns: string) => (await readdir(folderOfRuns)).filter((name) => !name.endsWith(".html"));
    const oldRuns = await shiftsIn(runsFolder);
    const repo = newRepo();
    const target = folder(repo.replace("/", "_"));
    onTestFinished(() => Promise.all([target, folder("owner_old")].map((one) => rm(one, { recursive: true, force: true }))).then(() => {}));
    await check(repo);
    expect(await save(repo)).toEqual({ go: "/" });
    expect(await read()).toMatchObject({ note: "mine", maxShiftUsd: 10, testCommands: [["jest"]], autoMerge: false, githubRepo: repo, authorName: "O. Wner" });
    expect(await readFile(path.join(projectFolder(root, "owner_old"), "settings.json"), "utf8")).toBe(before);
    expect(await shiftsIn(path.join(projectFolder(root, "owner_old"), "runs"))).toEqual(oldRuns);
    expect([existsSync(path.join(stateFolder, "shift.json")), existsSync(runsFolder)]).toEqual([false, false]);
    await check("owner/old");
    expect(await save("owner/old")).toEqual({ go: "/" });
    expect(await shiftsIn(runsFolder)).toEqual(oldRuns);
    expect(existsSync(path.join(stateFolder, "shift.json"))).toBe(true);
  });

  test("only another container: nothing is downloaded or moved, and merging and the author stay", async () => {
    const { check, save, read, folder, world, runsFolder } = await setUpSetup({ settings: settingsWith({ targetRepo: path.resolve("/repos/old"), worktreesFolder: path.resolve("/repos/trees") }) });
    world.origins[path.resolve("/repos/old")] = "https://github.com/owner/old.git";
    const runs = await readdir(runsFolder);
    await check("owner/old", { container: "other" });
    expect(await save("owner/old", { container: "other" })).toEqual({ go: "/" });
    expect(await read()).toMatchObject({ containerName: "other", autoMerge: true, authorName: "Me", targetRepo: path.resolve("/repos/old") });
    expect(await readdir(runsFolder)).toEqual(expect.arrayContaining(runs));
    expect(world.asked).not.toContain("git clone");
    expect(existsSync(folder("owner_old"))).toBe(false);
  });

  test("an existing folder is only used if it is this repository, and is never written into otherwise", async () => {
    const { check, save, folder, world, settingsFile } = await setUpSetup();
    const repo = newRepo();
    const target = folder(repo.replace("/", "_"));
    await mkdir(target);
    onTestFinished(() => rm(target, { recursive: true, force: true }));
    await writeFile(path.join(target, "mine.txt"), "keep");
    await check(repo);
    expect((await save(repo)).said).toContain("it is not this repository. It was left as it is.");
    expect(await readdir(target)).toEqual(["mine.txt"]);
    expect(existsSync(settingsFile)).toBe(false);
    world.origins[target] = `https://github.com/${repo}`;
    expect(await save(repo)).toEqual({ go: "/" });
    expect(await readdir(target)).toEqual(["mine.txt"]);
    expect(world.asked).not.toContain("git clone");
  });

  test("a download that fails leaves nothing behind and changes nothing", async () => {
    const { check, save, folder, settingsFile } = await setUpSetup({ download: "fails" });
    const repo = newRepo();
    await check(repo);
    expect((await save(repo)).said).toContain("could not be downloaded, so nothing was changed");
    expect([existsSync(folder(repo.replace("/", "_"))), existsSync(folder(`${repo.replace("/", "_")}.download`)), existsSync(settingsFile)]).toEqual([false, false, false]);
  });

  test("a settings file that changed after the check, or at the last moment, is not written over", async () => {
    const { check, save, folder, settingsFile, onLoad, root } = await setUpSetup({ settings: settingsWith() });
    const repo = newRepo();
    onTestFinished(() => rm(folder(repo.replace("/", "_")), { recursive: true, force: true }));
    await check(repo);
    const mine = JSON.stringify(settingsWith({ note: "newer" }));
    await writeFile(settingsFile, mine);
    expect((await save(repo)).said).toContain("was changed meanwhile, so nothing was written");
    const last = JSON.stringify(settingsWith({ note: "newest" }));
    onLoad(() => writeFile(settingsFile, last));
    expect((await save(repo)).said).toContain("was changed meanwhile, so nothing was written");
    expect(await readFile(settingsFile, "utf8")).toBe(last);
    expect(existsSync(path.join(root, "projects", "moving.json"))).toBe(false);
  });

  test("something that broke since the check is found again, and a damaged file is left alone", async () => {
    const { check, save, world, settingsFile } = await setUpSetup({ settings: settingsWith() });
    await check("owner/shop");
    world.containers = [];
    expect((await save("owner/shop")).said).toContain("Something has changed since the check");
    await writeFile(settingsFile, "{");
    expect((await check("owner/shop")).said).toContain("settings file is damaged");
    expect(await readFile(settingsFile, "utf8")).toBe("{");
  });

  test("while a shift runs, nothing can be checked or saved, and the button says why", async () => {
    const { press, blocks, world } = await setUpSetup({ settings: settingsWith(), isIdle: false });
    expect((await blocks()).get("repository")).toMatch(/ disabled>Change repository<.*Wait until it has ended\./s);
    for (const action of ["open-setup", "setup-check", "setup-save"]) {
      expect((await press(action, action === "open-setup" ? {} : { repo: "owner/shop" })).status).toBe(400);
    }
    expect(world.asked).toEqual([]);
    expect(whyNoSetup({ activity: { is: "starting" } })).toContain("A shift is running.");
    expect(whyNoSetup({ activity: { is: "starts again" } as never })).toContain("Stop it first.");
  });

  test("the setup needs the secret and the right origin like every other action", async () => {
    const { press, world } = await setUpSetup();
    expect((await press("setup-check", { repo: "owner/shop" }, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await press("setup-save", { repo: "owner/shop" }, { headers: { "x-nightshift-secret": "no" } })).status).toBe(403);
    expect(world.asked).toEqual([]);
  });
});

describe("moving the notes", () => {
  async function setUpFolders() {
    const root = await temporaryDirectory();
    const settingsFile = path.join(root, "settings.json");
    const put = async (...parts: string[]) => {
      const file = path.join(root, ...parts);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, parts.join("/"));
    };
    const text = (...parts: string[]) => readFile(path.join(root, ...parts), "utf8").catch(() => undefined);
    const cut = (from: string | null, step: "out" | "in") => writeFile(path.join(root, "projects", "moving.json"), JSON.stringify({ version: 1, from, to: "b", settings: "new", step }));
    return { root, settingsFile, put, text, cut };
  }

  test("a change that was cut off at any step is finished, and never puts two repositories together", async () => {
    const { root, settingsFile, put, text, cut } = await setUpFolders();
    // The state was moved away already, and the reports were not.
    await put("projects", "a", "state", "x");
    await put("runs", "x");
    await put("projects", "b", "state", "y");
    await cut("a", "out");
    await expect(assertNotMoving(root)).rejects.toThrow("Open the NightShift app once");
    await finishMove(root, settingsFile);
    expect([await text("projects", "a", "runs", "x"), await text("state", "y"), await text("runs", "x"), await text("settings.json")]).toEqual(["runs/x", "projects/b/state/y", undefined, "new"]);
    // After the new notes came in, nothing is moved out a second time.
    await cut("a", "in");
    await finishMove(root, settingsFile);
    expect(await text("state", "y")).toBe("projects/b/state/y");
    await assertNotMoving(root);
    await finishMove(root, settingsFile);
  });

  test("a file that cannot be read, a strange name and notes in the way stop it", async () => {
    const { root, settingsFile, put } = await setUpFolders();
    await put("state", "x");
    await put("projects", "a", "state", "x");
    expect([await canLeave(root, "a"), await canLeave(root, "c")]).toEqual([false, true]);
    await expect(changeProject(root, settingsFile, { from: null, to: "../x", settings: "" })).rejects.toThrow("not one that can be a folder");
    await put("projects", "moving.json");
    await expect(finishMove(root, settingsFile)).rejects.toThrow("cannot be read");
  });
});

test("the programs are found by their full path, also Claude Code below npm's folder", async () => {
  const there = new Set([String.raw`D:\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`, String.raw`C:\Program Files\GitHub CLI\gh.exe`, String.raw`tools\git.exe`]);
  const env = { Path: String.raw`tools;"D:\npm";\\server\share`, ProgramFiles: String.raw`C:\Program Files`, LOCALAPPDATA: String.raw`C:\Local` };
  const find = (setting: Parameters<typeof findProgram>[0]) => findProgram(setting, env, async (file) => there.has(file));
  expect(await find("claudeExecutable")).toBe(String.raw`D:\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`);
  expect(await find("ghExecutable")).toBe(String.raw`C:\Program Files\GitHub CLI\gh.exe`);
  expect(await find("gitExecutable")).toBeUndefined();
});
