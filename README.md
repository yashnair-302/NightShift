# NightShift

A crew of AI agents that looks after a code project while you sleep. It fixes technical debt, updates packages and takes care of its own pull requests. In the morning you get a report in simple words.

- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [How to run it](#how-to-run-it)
- [A real shift](#a-real-shift)
- [Try it with an example](#try-it-with-an-example)
- [Commands](#commands)
- [Settings](#settings)
- [Languages](#languages)
- [Safety](#safety)
- [Built with](#built-with)

## What it does

- **Finds work by itself:** open SonarQube issues, outdated packages and packages with known security holes.
- **Does one job at a time:** each fix gets its own branch and its own pull request on GitHub.
- **Checks every change:** the project's tests, a second AI that looks for mistakes, and SonarQube's quality gate.
- **Tries again once:** if a check fails, the reason goes into a second try. After that the job is left for you.
- **Looks after its pull requests:** if one conflicts or is outdated, NightShift makes it again.
- **Goes on after a stop:** if the shift is closed or crashes, it starts again by itself and continues with the same job, until its end time (on Windows). It waits until a usage limit resets, and it waits out lost connections.
- **Works with buttons:** start, stop and answer questions on a page in your browser that keeps itself up to date.
- **Easy to undo:** for everything that it merged, the report shows what changed and how to undo it. It never makes a change again that you undid, unless you say yes.
- **Suggests solutions:** for work that it could not solve, it suggests what could help and asks you before it tries.
- **Tells you what happened:** a page with what to do now, every pull request, and the whole night with exact times.

## How it works

```mermaid
flowchart TD
  A[Debt scout reads SonarQube] --> C[Foreman puts the jobs in order]
  B[Dependency scout looks for package updates] --> C
  C --> D[Tirion makes the fix in its own worktree]
  D --> E[Tests run in a Docker container]
  E --> F[Skeptic looks for mistakes]
  F --> G[Pull request on GitHub]
  G --> H[SonarQube quality gate]
  H --> I[Merged, or waits for you]
  E -- fails --> J[Babysitter explains why]
  F -- rejects --> J
  H -- fails --> J
  J -- second try, once --> D
  I --> K[Reporter and morning report]
```

| Agent | Its job |
|---|---|
| Debt scout | Chooses which SonarQube issues are safe to fix without a person |
| Dependency scout | Judges which package updates look safe |
| Foreman | Orders the jobs: security first, then bugs, small updates, code smells, and big updates last |
| Fixer (Tirion) | Writes the fix |
| Skeptic | Reviews the whole change and tries to find a reason to refuse it |
| Babysitter | Explains a failed check for the second try |
| Reporter | Writes the short summary of the night |

The agents only give advice and write code. Plain code decides everything that matters: what is allowed, whether the checks passed, and whether something may be merged.

Each job is one Omega workflow, saved after every step. That is why a job can go on after a crash instead of starting again.

**The guard** looks after a running shift on Windows. It is a scheduled task that checks once a minute, without a window and without administrator rights:

- If the shift was closed, crashed or gave no sign of life for 25 minutes, the guard starts it again in a new window. The end time and the spending so far stay the same.
- If Docker or the internet is not there yet, it tries again every minute. After several crashes in a row it waits longer each time, and after the sixth it stops trying.
- If something needs you, such as an expired sign-in, it does not start the shift. The report says what to do.
- When the shift ends or you stop it, the guard removes itself.

The guard cannot work while the computer is off, asleep or at the sign-in screen. After a restart of the computer, sign in to Windows, and let Docker and the container start with Windows. If you use `SONAR_TOKEN`, save it for your Windows user, not only in one window.

## How to run it

You need:

- Node.js 22.18 or later, git and Docker
- Tirion and Claude Code, both signed in to a Claude plan
- the GitHub CLI (`gh`), signed in as the owner of the repository
- a GitHub repository, public or private, also added to [SonarQube Cloud](https://sonarcloud.io)

**1. Get NightShift**

```
git clone https://github.com/yashnair-302/NightShift.git
cd NightShift
npm ci --ignore-scripts
npm run build
```

**2. Make a container for the tests.** The project's own code runs only in there, never on your computer. It needs the tools of your project's languages, for example Python for a Python project (see [Languages](#languages)). For an npm project, in the folder of the project that NightShift should look after:

```
docker run -d --name nightshift-target --cap-drop ALL --security-opt no-new-privileges --user node node:24-alpine sleep infinity
docker exec nightshift-target mkdir -p /home/node/work
docker cp package.json nightshift-target:/home/node/work/
docker cp package-lock.json nightshift-target:/home/node/work/
docker exec -w /home/node/work nightshift-target npm ci --ignore-scripts
```

These two steps need a person who knows computers once. From then on, everything works with buttons.

**3. Open the app:** double-click `NightShift.cmd`. It opens in your browser. A second double-click opens the same app again.

**4. Choose the repository.** The first time, the app asks for it: type `owner/name` or paste its link from GitHub, and press **Check**. Each line says what is fine or what to do, for example **Sign in to GitHub**. Choose the container for the tests from the list. Once every line is fine, press **Save**. NightShift then downloads the repository into a new folder next to its own and writes the settings. It never asks for a password or a token.

Later, **Change repository** on the start page does the same. The notes and reports of each repository stay in a folder of their own, in `projects`, and come back when you choose it again. Settings that the page does not show, such as your own test commands, stay as they are. Merging starts switched off for a new repository.

Instead of this page, a developer can copy `settings.example.json` to `settings.json` and change the values (see [Settings](#settings)). With the commands above, `containerName` is `nightshift-target` and `containerProjectFolder` is `/home/node/work`.

**5. Work with the app:**

- **Start night shift** asks when it should end. The shift works in a window of its own.
- The start page shows what NightShift is doing, what it has cost so far, what needs you, and all reports. It keeps itself up to date.
- For a problem that NightShift could not solve, choose **Solve now**, **Next shift**, **Later** or **No**.
- **Merge safe changes by itself** switches on and off whether NightShift merges. "Details" says what counts as safe. No button merges or closes a pull request.
- **Stop after this job** lets the job at work come to its end. **Stop now** cuts it off, and the next shift goes on with it.
- **Close NightShift** ends only the app. A running shift goes on.

Keep the computer on and awake during the shift. If you only close the window of the shift, the guard starts it again.

**The saved reports** also work without the app: open `runs/index.html`. Each shift has its own folder there, with the page `report.html`, the same as text in `report.md`, and the full log in `steps.jsonl`.

**To undo a merge,** open its pull request from the section "Merged by NightShift" in the report, press Revert at the bottom, and merge the pull request that GitHub makes from it.

## A real shift

On 23 December 2026, NightShift worked by itself from 4:02 PM to 10:21 PM (Indian time). It ran out of new jobs at 8:07 PM and kept looking for work until the end.

- [The report as a web page](https://yashnair-302.github.io/NightShift/2026-12-23T16-02/report.html), or [as text](runs/2026-12-23T16-02/report.md)
- [The full log](runs/2026-12-23T16-02/steps.jsonl), exactly as NightShift wrote it. Its times are in UTC, 5 hours 30 minutes behind Indian time.

## Try it with an example

`example-job.json` is one small, harmless job, so that you can see the whole way from a fix to a pull request without a full night:

1. Fork [forta-network/forta-bot-sdk](https://github.com/forta-network/forta-bot-sdk), clone your fork, and add it to SonarQube Cloud.
2. Follow steps 1 to 4 above for your fork.
3. Run the job:

```
node dist/main.js settings.json example-job.json
```

NightShift makes the fix, runs the tests in the container, lets the Skeptic review it, opens a pull request in your fork and waits for the quality gate.

## Commands

The app needs none of them. They do the same as its buttons, for developers.

| Command | What it does |
|---|---|
| `node dist/main.js shift settings.json --until 06:00` | Runs a night shift until this time. With `--no-guard` at the end, it does not start again by itself |
| `node dist/main.js app` | Opens the app, as `NightShift.cmd` does |
| `node dist/main.js stop settings.json` | Ends the running shift, writes its report and does not let it start again |
| `node dist/main.js approve settings.json` | Asks you about each suggested solution and each change that you undid: now, next shift, later or no |
| `node dist/main.js dashboard settings.json` | Checks what is solved by now and writes all report pages again |
| `node dist/main.js report settings.json` | Writes the newest report again |
| `node dist/main.js babysit settings.json` | Shows the state of the open pull requests |
| `node dist/main.js scout settings.json jobs` | Writes the SonarQube jobs that it finds to the folder `jobs` |
| `node dist/main.js settings.json <job file>` | Runs one job |

The exit code is 0 if all went well, 1 if something was not finished, and 2 if something needs you, such as a wrong setting or a missing sign-in.

## Settings

| Setting | Meaning |
|---|---|
| `targetRepo` | Full path of the project to look after |
| `worktreesFolder` | Full path of a folder for the working copies, outside the project |
| `githubRepo`, `baseBranch` | The repository as `owner/name`, and its default branch |
| `sonarProjectKey` | The project's key on SonarQube Cloud |
| `gitExecutable`, `ghExecutable`, `dockerExecutable`, `tirionExecutable`, `claudeExecutable` | Full paths of the programs. On Windows, `claudeExecutable` must be `claude.exe` and not `claude.cmd` |
| `model`, `effort` | What Tirion uses for the fixes |
| `scoutModel`, `babysitterModel`, `skepticModel` | Models of the other agents. The foreman and the reporter use the scout's |
| `authorName`, `authorEmail` | Author of the commits |
| `containerName` | The container for the tests |
| `containerProjectFolder` | Only for an npm project: the folder in the container that holds `node_modules` |
| `testCommands` | The test commands, each a list of arguments. They run at the same time. Without it, the usual command of each language runs (see [Languages](#languages)) |
| `languages` | Names such as `["python", "typescript"]`, used instead of GitHub's answer. Empty: GitHub is asked |
| `recipes` | What differs from the built-in recipe of a language, or a recipe for another language (see [Languages](#languages)) |
| `timeLimitSeconds`, `testTimeLimitSeconds`, `installTimeLimitSeconds`, `gateTimeLimitSeconds` | Longest time for one fix, the tests, an install and the quality gate |
| `waitSeconds`, `idleWaitSeconds` | Wait after a temporary problem, and when there is no work |
| `flakyCheckSeconds` | How often the unchanged project is tested again to find tests that fail by chance. `0` for never |
| `maxShiftUsd` | Spending cap of one shift, estimated at list prices |
| `autoMerge` | `true`: NightShift merges safe changes itself. `false`: every change waits for you |
| `maxMergeFiles`, `maxMergeLines` | Largest change that it may merge itself. `null` for no limit. A file that is not text always waits for you |
| `groupSmallUpdates` | `true`: small, safe updates share one pull request |
| `reportIssue` | `true`: each shift also opens a GitHub issue with its report. In a public repository, everyone can read it |

A public SonarQube project needs no token. For a private one, set the environment variable `SONAR_TOKEN`. It is never logged or saved.

## Languages

At the start of a shift, NightShift asks GitHub which languages the project has and looks for their package files, also in subfolders such as `backend/`. This works for **private repositories** too, because it uses the sign-in of the GitHub CLI. If GitHub does not find the repository, either the name is wrong or this account may not open it.

| Language | Package files | Package updates | Usual test command |
|---|---|---|---|
| JavaScript, TypeScript | `package.json` with `package-lock.json` in the top folder | yes | `npm test` |
| Python | `requirements.txt` | yes, for lines such as `name==1.2.3` | `python -m pytest` |
| Go | `go.mod` | yes | `go test ./...` |
| Rust | `Cargo.toml` with `Cargo.lock` | yes, as far as `Cargo.toml` allows | `cargo test --locked` |
| PHP | `composer.json` with `composer.lock` | yes, as far as `composer.json` allows | `vendor/bin/phpunit` |
| Ruby | `Gemfile` with `Gemfile.lock` | yes, as far as the `Gemfile` allows | `bundle exec rspec` |
| C# | `*.csproj` | yes | `dotnet test` |
| Java, Kotlin | `pom.xml` or `build.gradle` | no | `mvn -B test` or `./gradlew test` |

SonarQube issues are fixed in every language. Known security holes are looked up only for npm; for the others the report says that this was not checked. To learn how old a version is, NightShift asks the public package registry of the language, which then sees the names of your packages.

**Merging:** for other projects than npm ones, NightShift merges nothing by itself until you name the files that your tests cover:

```json
"recipes": { "python": { "covers": ["app/**"] } }
```

**Another language** needs a recipe of its own in the settings, without any change to NightShift. These four fields are enough for tests and SonarQube fixes:

```json
"recipes": {
  "elixir": {
    "languages": ["Elixir"],
    "tool": "Mix",
    "files": ["mix.exs", "mix.lock"],
    "install": ["mix", "deps.get"],
    "test": ["mix", "test"]
  }
}
```

For package updates, it also says how to list the packages (`list`), where to ask for new versions (`releases`) and how to make one update (`update`). The built-in recipes in `src/recipes.ts` have the same fields and show how. Every value of a built-in recipe can be changed in the settings too.

## Safety

- **Your project's code runs only in the container.** npm and PHP packages are installed without their scripts.
- **Forbidden changes are refused by code:** GitHub workflows, SonarQube settings, comments that hide a problem, and deleted, skipped or missing tests.
- **Merging is off by default.** When it is on, a change is merged only if the tests, the Skeptic and the quality gate passed on exactly that version. Major updates, risky changes and files that the tests do not cover always wait for you.
- **New package versions wait 7 days,** unless they fix a known security hole. If it is not certain that an update is small, or how old it is, it waits for you.
- **Text from outside is only data.** Nothing in an issue, a package or a log can give the agents orders that change these rules.
- **Only this computer reaches the app.** It answers only its own pages, each start has a new secret, and a button can only do one of a fixed list of things. It never takes a command or a path from the browser. The app can change only the merge switch and, on its setup page, the repository with its folders, base branch, SonarQube key, container and author.
- **It never pushes by force** and touches only its own branches, which start with `nightshift/`.

## Built with

- **Tirion** wrote the code of this project, and writes every fix of the crew.
- **Omega** (`@future-agi/omega-core`) runs the crew's agents and workflows.
- **SonarQube Cloud** finds the technical debt and decides with its quality gate.
- **Claude Code** wrote the project plan and the task descriptions for Tirion, reviewed and tested the results, made the commits and helped with the video. The crew's agents also run through it on a Claude plan.
- **Claude models:** Opus 5.5 and 5.6 in Tirion for building, Sonnet 5.5 for the fixes and the Skeptic, Haiku 5.5 for the other agents.
- **TypeScript and Node.js** for the program, **Vitest** for its tests.
- **Docker** runs the project's code, and **git** and the **GitHub CLI** handle branches and pull requests.

## License

[MIT](LICENSE)
