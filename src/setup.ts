/*
 * The setup page of the app: which repository NightShift looks after. It may change only the repository, its folders, the base branch, the
 * SonarQube key, the container and the author, and only after every check passed twice. Everything else in the settings file stays.
 */
import { rm } from "node:fs/promises";
import path from "node:path";
import { Refused, type ActionPlan, type Reply, type Values } from "./app-actions.ts";
import type { AppState } from "./app-state.ts";
import { readText, renameWithRetry, writeFileAtomic } from "./atomic-file.ts";
import type { Git } from "./git.ts";
import type { Account } from "./github.ts";
import { blockOf, buttons, html, linkToStart, NOTHING, type Block } from "./html.ts";
import { exists } from "./paths.ts";
import { canLeave, changeProject, savedSettings } from "./projects.ts";
import { isGitHubAddress } from "./remote.ts";
import { folderNameOf, readRepoName, suggestedKey } from "./repo-name.ts";
import { checkAll, CONTAINER_NAME, type CheckResult, type CheckTools, type Choice, type Found } from "./setup-check.ts";
import type { Settings } from "./settings.ts";
import { SetupError } from "./setup-error.ts";
import type { ShiftProcesses } from "./shift-process.ts";
import type { StateLock } from "./state-lock.ts";

const CLONE_LIMIT_MS = 60 * 60_000;
const SONAR_KEY = /^[\w.:-]{1,200}$/;
const SIGN_IN = ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"];

export interface SetupOptions {
  root: string;
  settingsFile: string;
  /** The settings that come with NightShift, for the first time. */
  exampleFile: string;
  tools: CheckTools;
  git: (executable: string) => Git;
  /** Reads and checks a settings file as every command does. */
  loadSettings: (file: string) => Promise<unknown>;
  processes: Pick<ShiftProcesses, "start">;
  lock: (stateFolder: string) => Promise<StateLock>;
  now: () => Date;
  forget: () => void;
  read: () => Promise<AppState>;
  /** Lets no look at GitHub write notes while they are moved. */
  holdLooks: () => Promise<() => void>;
}

/** What the person typed last, and what the check found. */
interface Draft {
  choice: Choice;
  result: CheckResult | undefined;
  /** The settings file as it was at the check. */
  seen: string | undefined;
}

type Fields = Record<string, unknown>;

function parseSettings(text: string | undefined): Fields | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : undefined;
  } catch {
    return undefined;
  }
}

/** Why the repository cannot be changed now, or undefined if it can. */
export function whyNoSetup({ activity }: Pick<AppState, "activity">): string | undefined {
  switch (activity.is) {
    case "idle":
      return undefined;
    case "running":
    case "starting":
      return "A shift is running. The repository can be changed once it has ended.";
    case "starts again":
      return "A shift is waiting to start again. Stop it first.";
    default:
      return "Another NightShift command is at work. Wait until it has ended.";
  }
}

/** GitHub's own address for an account that shows no other one, so that no private address gets into a commit. */
function authorOf({ login, id, name }: Account): Pick<Settings, "authorName" | "authorEmail"> {
  const isUsable = name !== null && /[\p{L}\p{N}]/u.test(name) && !/[<>\p{Cc}]/u.test(name);
  return { authorName: isUsable ? name.trim() : login, authorEmail: `${id}+${login}@users.noreply.github.com` };
}

export function createSetup(options: SetupOptions) {
  const { root, settingsFile, exampleFile, tools, git, loadSettings, processes, lock, now, forget, read, holdLooks } = options;
  let draft: Draft | undefined;

  /** Undefined if there is no file. One that is damaged is no reason to write over what a person put in it. */
  const readCurrent = async (): Promise<{ text: string | undefined; fields: Fields | undefined }> => {
    const text = await readText(settingsFile);
    const fields = parseSettings(text);
    if (text !== undefined && fields === undefined) {
      throw new Refused("The settings file is damaged, so nothing is written over it. A person who knows computers must look at it first.");
    }
    return { text, fields };
  };

  const currentRepo = (fields: Fields | undefined): string | undefined => (typeof fields?.["githubRepo"] === "string" ? readRepoName(fields["githubRepo"]) : undefined);

  const readChoice = ({ repo: given = "", sonar = "", container = "" }: Values): Choice => {
    const repo = readRepoName(given);
    if (repo === undefined) {
      throw new Refused('This is not a GitHub repository. Type it as "owner/name", or copy its link from github.com.');
    }
    // The suggestion for another repository is not what the person wants for this one.
    const isOldSuggestion = draft !== undefined && draft.choice.repo !== repo && sonar.trim() === draft.choice.sonarKey;
    const sonarKey = isOldSuggestion || sonar.trim() === "" ? suggestedKey(repo) : sonar.trim();
    if (!SONAR_KEY.test(sonarKey)) {
      throw new Refused("This is not a key of a SonarQube project. It has only letters, digits, dots, dashes, underscores and colons.");
    }
    if (container !== "" && !CONTAINER_NAME.test(container)) {
      throw new Refused("This is not the name of a container.");
    }
    return { repo, sonarKey, container };
  };

  const assertFree = async (): Promise<void> => {
    forget();
    const why = whyNoSetup(await read());
    if (why !== undefined) {
      throw new Refused(why);
    }
  };

  const runCheck = async (choice: Choice): Promise<Draft> => {
    const { text, fields } = await readCurrent();
    const result = await checkAll(choice, (fields ?? {}) as Partial<Settings>, tools);
    // With one container there is nothing to choose.
    const only = choice.container === "" && result.containers.length === 1 ? { ...choice, container: result.containers[0]! } : undefined;
    draft = only === undefined ? { choice, result, seen: text } : { choice: only, result: await checkAll(only, (fields ?? {}) as Partial<Settings>, tools), seen: text };
    return draft;
  };

  const check = async (values: Values): Promise<Reply> => {
    const choice = readChoice(values);
    await assertFree();
    const { result } = await runCheck(choice);
    const wrong = result!.lines.filter(({ isFine }) => !isFine).length;
    return { said: wrong === 0 ? "Everything is fine. You can save it now." : `${wrong === 1 ? "One thing is" : `${wrong} things are`} missing. The list says what to do.` };
  };

  const isRepo = async (runGit: Git, folder: string, repo: string): Promise<boolean> => {
    try {
      const top = (await runGit(["rev-parse", "--show-toplevel"], { cwd: folder })).trim();
      const address = (await runGit(["remote", "get-url", "origin"], { cwd: folder })).trim();
      return path.relative(path.resolve(top), folder) === "" && isGitHubAddress(address, repo);
    } catch {
      return false;
    }
  };

  /** Downloads into a folder of its own first, so that a download that fails leaves nothing that looks like the project. */
  const download = async (runGit: Git, repo: string, folder: string, gh: string): Promise<void> => {
    const temporary = `${folder}.download`;
    // Git asks the GitHub CLI for the sign-in, also later in this repository. No token is written anywhere.
    const helper = `!'${gh.replaceAll("\\", "/").replaceAll("'", String.raw`'\''`)}' auth git-credential`;
    const signIn = "credential.https://github.com.helper";
    await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    try {
      await runGit(
        ["clone", "--quiet", "--no-recurse-submodules", "--template=", "-c", `${signIn}=`, "-c", `${signIn}=${helper}`, "--", `https://github.com/${repo}.git`, temporary],
        { cwd: path.dirname(folder), timeLimitMs: CLONE_LIMIT_MS },
      );
      await renameWithRetry(temporary, folder);
    } catch (error) {
      await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
      throw new Refused("The repository could not be downloaded, so nothing was changed. Look at the internet connection and the free space on the disk, then press Save again.", { cause: error });
    }
  };

  /** The folder with the repository and the one for the working copies. */
  const findFolders = async (repo: string, fields: Fields | undefined, { programs }: Found): Promise<Pick<Settings, "targetRepo" | "worktreesFolder">> => {
    const runGit = git(programs.gitExecutable);
    const earlier = currentRepo(fields)?.toLowerCase() === repo.toLowerCase() ? fields : parseSettings(await readText(savedSettings(root, folderNameOf(repo))));
    const { targetRepo, worktreesFolder } = earlier ?? {};
    if (typeof targetRepo === "string" && typeof worktreesFolder === "string" && path.isAbsolute(targetRepo) && (await isRepo(runGit, targetRepo, repo))) {
      return { targetRepo, worktreesFolder };
    }
    const folder = path.join(path.dirname(root), folderNameOf(repo));
    if (!(await exists(folder))) {
      await download(runGit, repo, folder, programs.ghExecutable);
    } else if (!(await isRepo(runGit, folder, repo))) {
      throw new Refused(`There is already a folder ${path.basename(folder)} next to NightShift, and it is not this repository. It was left as it is. Rename or move it, then press Save again.`);
    }
    return { targetRepo: folder, worktreesFolder: `${folder}-worktrees` };
  };

  /** Where the notes of the repository go that is left, or null if they stay. */
  const findOld = async (repo: string, fields: Fields | undefined): Promise<string | null> => {
    const old = currentRepo(fields);
    if (old !== undefined) {
      return old.toLowerCase() === repo.toLowerCase() ? null : folderNameOf(old);
    }
    // Without settings nobody knows which repository these notes are about, so they are never taken for the new one's.
    return (await exists(path.join(root, "state", "shift.json"))) ? `earlier-${now().toISOString().slice(0, 19).replaceAll(":", "-").toLowerCase()}` : null;
  };

  const write = async (choice: Choice, found: Found, seen: string | undefined): Promise<void> => {
    const { fields } = await readCurrent();
    const base = fields ?? parseSettings(await readText(exampleFile));
    if (base === undefined) {
      throw new Refused("The file settings.example.json is missing or damaged. A person who knows computers must bring it back.");
    }
    const repo = readRepoName(found.facts.name) ?? choice.repo;
    const isNew = currentRepo(fields)?.toLowerCase() !== repo.toLowerCase();
    const folders = await findFolders(repo, fields, found);
    // The example names commands and folders that only show how they look.
    const { testCommands, containerProjectFolder: _shown, ...rest } = base;
    const folder = found.containerProjectFolder ?? (fields === undefined ? undefined : base["containerProjectFolder"]);
    const next = {
      ...rest, ...(fields === undefined ? found.programs : {}), ...folders, ...(isNew ? { autoMerge: false, ...authorOf(found.account) } : {}), baseBranch: found.facts.defaultBranch, sonarProjectKey: choice.sonarKey,
      githubRepo: repo, containerName: choice.container, ...(folder === undefined ? {} : { containerProjectFolder: folder }), ...(fields === undefined || testCommands === undefined ? {} : { testCommands }),
    };
    const text = `${JSON.stringify(next, null, 2)}\n`;
    const trial = path.join(root, "projects", "settings.trial.json");
    try {
      await writeFileAtomic(trial, text);
      await loadSettings(trial);
    } catch (error) {
      throw error instanceof SetupError ? new Refused("The new settings do not fit together, so nothing was changed. A person who knows computers must look at the settings file.", { cause: error }) : error;
    } finally {
      await rm(trial, { force: true });
    }
    const from = await findOld(repo, fields);
    if (from !== null && !(await canLeave(root, from))) {
      throw new Refused(`There are already other notes in projects/${from}, so nothing was moved. A person who knows computers must look at them first.`);
    }
    // Someone may have changed the file while everything was checked and downloaded.
    if ((await readText(settingsFile)) !== seen) {
      throw new Refused("The settings file was changed meanwhile, so nothing was written. Press Check again.");
    }
    if (seen !== undefined) {
      await writeFileAtomic(savedSettings(root, from ?? folderNameOf(repo)), seen);
    }
    await changeProject(root, settingsFile, { from, to: folderNameOf(repo), settings: text });
  };

  const save = async (values: Values): Promise<Reply> => {
    const choice = readChoice(values);
    await assertFree();
    const checked = draft;
    if (checked?.result?.found === undefined || JSON.stringify(checked.choice) !== JSON.stringify(choice)) {
      throw new Refused("Press Check first. It can be saved once every line is fine.");
    }
    const { seen } = checked;
    const { result } = await runCheck(choice);
    if (result?.found === undefined) {
      return { said: "Something has changed since the check, so nothing was saved. The list says what to do." };
    }
    if (draft!.seen !== seen) {
      return { said: "The settings file was changed meanwhile, so nothing was written. Look at the list, then press Save again." };
    }
    // No shift and no command can start while the notes are moved.
    let held: StateLock;
    try {
      held = await lock(path.join(root, "state"));
    } catch (error) {
      throw error instanceof SetupError ? new Refused(whyNoSetup({ activity: { is: "busy" } })!, { cause: error }) : error;
    }
    const release = await holdLooks();
    try {
      await write(choice, result.found, seen);
    } finally {
      release();
      await held.release();
    }
    draft = undefined;
    forget();
    return { go: "/" };
  };

  const signIn = async (): Promise<Reply> => {
    const gh = (parseSettings(await readText(settingsFile))?.["ghExecutable"] as string | undefined) ?? (await tools.find("ghExecutable"));
    if (gh === undefined) {
      return { said: "The GitHub CLI is not installed on this computer. Install it from cli.github.com, then open NightShift again." };
    }
    // GitHub's own program asks for the sign-in in a window of its own. NightShift sees nothing of it.
    await processes.start({ node: gh, args: SIGN_IN, folder: root });
    return { said: "A window for the sign-in opened. Follow it, then press Check again." };
  };

  const actions: Record<string, ActionPlan> = {
    "open-setup": {
      takes: [],
      async run() {
        await assertFree();
        return { go: "/setup" };
      },
    },
    "setup-check": { takes: ["repo", "sonar", "container"], run: check },
    "setup-save": { takes: ["repo", "sonar", "container"], run: save },
    "setup-sign-in": { takes: [], run: signIn },
  };

  const page = async (view: string, state: AppState, busy: ReadonlySet<string> = new Set()): Promise<{ title: string; blocks: Block[] } | undefined> => {
    if (view !== "setup") {
      return undefined;
    }
    const { choice, result } = draft ?? {};
    const fields = parseSettings(await readText(settingsFile));
    const current = currentRepo(fields);
    const [repo, sonar, container] = [choice?.repo ?? current ?? "", choice?.sonarKey ?? (typeof fields?.["sonarProjectKey"] === "string" ? fields["sonarProjectKey"] : ""), choice?.container ?? (typeof fields?.["containerName"] === "string" ? fields["containerName"] : "")];
    const containers = result?.containers ?? [];
    const isBusy = busy.has("setup-save") ? "NightShift checks everything again and downloads the repository. This can take some minutes." : undefined;
    const whyNot = isBusy ?? (busy.has("setup-check") ? "NightShift is checking." : whyNoSetup(state));
    const all = "repo sonar container";
    const line = ({ isFine, name, text }: CheckResult["lines"][number]) => html`<li class="${isFine ? "good" : "bad"}"><span class="sign" aria-hidden="true">${isFine ? "✓" : "✗"}</span><strong>${name}${isFine ? "" : " (not fine yet)"}:</strong> ${text}</li>`;
    return {
      title: "NightShift, repository",
      blocks: [
        blockOf("head", html`${current === undefined ? NOTHING : html`<p>${linkToStart("Back to the start page")}</p>`}<h1>${current === undefined ? "Which repository should NightShift look after?" : `Change repository. Now it looks after ${current}`}</h1>
<p>NightShift works on one GitHub repository of yours, public or private. The reports and notes of each repository are kept apart.</p>`),
        blockOf("form", html`<p><label for="repo">GitHub repository, as owner/name or as a link</label><input type="text" id="repo" value="${repo}" data-fixed="yes" maxlength="190" autocomplete="off" spellcheck="false"></p>
<p><label for="sonar">Key of the SonarQube Cloud project. Leave it empty for the usual one</label><input type="text" id="sonar" value="${sonar}" data-fixed="yes" maxlength="190" autocomplete="off" spellcheck="false"></p>
${containers.length === 0 ? html`<input type="hidden" id="container" value="${container}" data-fixed="yes">` : html`<p><label for="container">Container for the tests</label><select id="container" data-fixed="yes"><option value="">Choose one</option>${containers.map((name) => html`<option value="${name}"${name === container ? html` selected` : NOTHING}>${name}</option>`)}</select></p>`}
<p class="quiet">Never type a password or a token here. NightShift does not need one.</p>`),
        blockOf("check", buttons([{ label: "Check", action: "setup-check", field: all, whyNot }])),
        blockOf("lines", result === undefined ? NOTHING : html`<h2>What the check found</h2><ul class="plain-list">${result.lines.map(line)}</ul>${
          result.lines.some(({ help }) => help === "sign in") ? buttons([{ label: "Sign in to GitHub", action: "setup-sign-in", whyNot }]) : NOTHING}`),
        blockOf("save", buttons([{ label: "Save", action: "setup-save", field: all, whyNot: whyNot ?? (result?.found === undefined ? "It can be saved once every line of the check is fine." : undefined) }])),
      ],
    };
  };

  return { actions, page, firstPage: ({ hasSettings }: AppState): "/setup" | undefined => (hasSettings ? undefined : "/setup"), whyNot: whyNoSetup };
}
