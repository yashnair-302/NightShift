# NightShift

A crew of AI agents that looks after a code project while you sleep. It fixes technical debt, updates packages and takes care of its own pull requests. In the morning you get a report in simple words.

- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [How to run it](#how-to-run-it)
- [Try it with an example](#try-it-with-an-example)
- [Commands](#commands)
- [Settings](#settings)
- [Safety](#safety)
- [Built with](#built-with)

## What it does

- **Finds work by itself:** open SonarQube issues, outdated packages and packages with known security holes.
- **Does one job at a time:** each fix gets its own branch and its own pull request on GitHub.
- **Checks every change:** the project's tests, a second AI that looks for mistakes, and SonarQube's quality gate.
- **Tries again once:** if a check fails, the reason goes into a second try. After that the job is left for you.
- **Looks after its pull requests:** if one conflicts or is outdated, NightShift makes it again.
- **Goes on after a stop:** started again with the same end time, it continues with the same job. It waits out usage limits and lost connections.
- **Suggests solutions:** for work that it could not solve, it suggests what could help and asks you before it tries.
- **Tells you what happened:** a page with what to do now, every pull request, and the whole night with exact times.

## How it works

```mermaid
flowchart TD
  A[Debt scout reads SonarQube] --> C[Foreman puts the jobs in order]
  B[Dependency scout reads npm] --> C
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

## How to run it

You need:

- Node.js 22.18 or later, git and Docker
- Tirion and Claude Code, both signed in to a Claude plan
- the GitHub CLI (`gh`), signed in as the owner of the repository
- a GitHub repository with a `package.json` and `package-lock.json`, also added to [SonarQube Cloud](https://sonarcloud.io)

**1. Get NightShift**

```
git clone https://github.com/yashnair-302/NightShift.git
cd NightShift
npm ci --ignore-scripts
npm run build
```

**2. Make a container for the tests.** The project's own code runs only in there, never on your computer. In the folder of the project that NightShift should look after:

```
docker run -d --name nightshift-target --cap-drop ALL --security-opt no-new-privileges --user node node:24-alpine sleep infinity
docker exec nightshift-target mkdir -p /home/node/work
docker cp package.json nightshift-target:/home/node/work/
docker cp package-lock.json nightshift-target:/home/node/work/
docker exec -w /home/node/work nightshift-target npm ci --ignore-scripts
```

**3. Fill in the settings.** Copy `settings.example.json` to `settings.json` and change the values (see [Settings](#settings)). With the commands above, `containerName` is `nightshift-target` and `containerProjectFolder` is `/home/node/work`.

**4. Start a night shift** and say when it should end:

```
node dist/main.js shift settings.json --until 06:00
```

**5. Read the report** in the morning: open `runs/index.html` in your browser. Each shift has its own folder there, with the page `report.html`, the same as text in `report.md`, and the full log in `steps.jsonl`.

Keep the computer on and awake during the shift.

## Try it with an example

`example-job.json` is one small, harmless job, so that you can see the whole way from a fix to a pull request without a full night:

1. Fork [forta-network/forta-bot-sdk](https://github.com/forta-network/forta-bot-sdk), clone your fork, and add it to SonarQube Cloud.
2. Follow steps 1 to 3 above for your clone. Set `baseBranch` to `master`.
3. Run the job:

```
node dist/main.js settings.json example-job.json
```

NightShift makes the fix, runs the tests in the container, lets the Skeptic review it, opens a pull request in your fork and waits for the quality gate.

## Commands

| Command | What it does |
|---|---|
| `node dist/main.js shift settings.json --until 06:00` | Runs a night shift until this time |
| `node dist/main.js approve settings.json` | Asks you about each suggested solution: now, next shift, later or no |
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
| `containerName`, `containerProjectFolder` | The container for the tests, and the folder in it that holds `node_modules` |
| `testCommands` | The test commands, each a list of arguments. They run at the same time |
| `timeLimitSeconds`, `testTimeLimitSeconds`, `installTimeLimitSeconds`, `gateTimeLimitSeconds` | Longest time for one fix, the tests, an install and the quality gate |
| `waitSeconds`, `idleWaitSeconds` | Wait after a temporary problem, and when there is no work |
| `flakyCheckSeconds` | How often the unchanged project is tested again to find tests that fail by chance. `0` for never |
| `maxShiftUsd` | Spending cap of one shift, estimated at list prices |
| `autoMerge` | `true`: NightShift merges safe changes itself. `false`: every change waits for you |
| `maxMergeFiles`, `maxMergeLines` | Largest change that it may merge itself |
| `groupSmallUpdates` | `true`: small, safe updates share one pull request |
| `reportIssue` | `true`: each shift also opens a GitHub issue with its report. In a public repository, everyone can read it |

A public SonarQube project needs no token. For a private one, set the environment variable `SONAR_TOKEN`. It is never logged or saved.

## Safety

- **Your project's code runs only in the container,** and packages are installed without their scripts.
- **Forbidden changes are refused by code:** GitHub workflows, SonarQube settings, comments that hide a problem, and deleted, skipped or missing tests.
- **Merging is off by default.** When it is on, a change is merged only if the tests, the Skeptic and the quality gate passed on exactly that version. Major updates, risky changes and files that the tests do not cover always wait for you.
- **New package versions wait 7 days,** unless they fix a known security hole.
- **Text from outside is only data.** Nothing in an issue, a package or a log can give the agents orders that change these rules.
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
