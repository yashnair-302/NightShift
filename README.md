# NightShift

An overnight maintenance crew for one repository. It will fix technical debt, update packages and look after its own pull requests.

**Status:** the job workflow, crash recovery, git worktrees, the Tirion fixer and the debt scout work. The quality gate check is built, but no step calls it yet. Tests, review and GitHub are still stubs that always say yes, so a job that ends as `merged` has only a local commit on its branch. Nothing is pushed.

## Use

Needs Node 22.18 or later, git, and Tirion and Claude Code, both signed in to a Claude plan.

```
npm ci --ignore-scripts
npm run build
npm test
npm run coverage
node dist/main.js scout settings.json jobs
node dist/main.js settings.json jobs/<job id>.json
```

The first `main.js` command finds jobs, and the second runs one.

Without a job file, it only resumes unfinished jobs. The exit code is 0 when every job finished, 1 when one did not, and 2 when something needs you, such as a wrong setting or a missing sign-in.

Copy `settings.example.json` to `settings.json` (git ignores it) and fill it in:

| Setting | Meaning |
|---|---|
| `targetRepo` | Full path of the repo to work on |
| `worktreesFolder` | Full path of a folder for the job worktrees, outside the target repo |
| `baseBranch` | Local branch that each job starts from. It is not fetched first |
| `gitExecutable` | Full path of git, used for every git command. In PowerShell, `(Get-Command git).Source` shows it |
| `tirionExecutable` | Full path of Tirion |
| `model`, `effort` | What Tirion runs on |
| `timeLimitSeconds` | Longest time for one Tirion run |
| `waitSeconds` | Wait after a temporary problem that names no reset time |
| `sonarProjectKey` | Key of the target's project on SonarQube Cloud |
| `claudeExecutable` | Full path of Claude Code. On Windows this must be `claude.exe` itself, in `node_modules\@anthropic-ai\claude-code\bin` of an npm install, not `claude.cmd` |
| `scoutModel` | Model of the debt scout |
| `authorName`, `authorEmail` | Author of the crew's commits |
| `gateTimeLimitSeconds` | Longest wait for the quality gate of one commit |

A public SonarQube project needs no token. For a private one, set the environment variable `SONAR_TOKEN`. NightShift does not read `.env` by itself; `node --env-file=.env dist/main.js ...` does. The token is only sent to `https://sonarcloud.io`, in a header. It is never logged or saved, and git, Tirion and Claude Code do not get it.

The scout writes job files, and you can write your own. A job file holds an `id` (lowercase letters, digits and dashes), a `title` for the commit, and `instructions`, the full task text for Tirion:

```json
{ "id": "my-job", "title": "Fix one thing", "instructions": "What to fix, and where" }
```

## How the scout finds jobs

`scout` reads the open issues of the main branch and makes one job per file and rule: bugs and vulnerabilities first, then code smells. It drops files that the fixer may not change or that are not in the base branch. A Claude agent without tools then decides which of the rest are safe to fix unattended. It can only leave jobs out; code checks its answer.

The output folder gets one `<job id>.json` per job, and `skipped.json` with the order of the jobs and the reason for each one left out. A repeat replaces only the scout's own files.

- SonarQube's last scan must be of the commit that the local base branch is at, or the line numbers could be wrong. If not, the scout stops with exit code 2.
- A job for a file that is not JavaScript or TypeScript gets `"mayMergeAlone": false`, because the target's tests do not cover it. The merge step will use this.
- The same file and rule always get the same job id. If an issue comes back after its job finished, the crew sees the job as done.
- An invalid answer gets one more try, then the scout fails with exit code 1. A usage limit is waited out.

The agent runs on the signed-in Claude plan, never on an API key. The wording of Claude Code's own errors has not been checked against a real failure; correct it in `src/claude-provider.ts` or `src/outcome.ts` if a logged message differs.

## The quality gate

`createGateCheck` in `src/gate.ts` waits for the gate of a pull request. It accepts a result only if SonarQube analysed exactly the wanted commit, and checks the commit again after reading. A missing pull request, an older commit or the status `NONE` means waiting. When the time is up, the check fails; it never passes without a result.

## How a job runs

```
claim -> worktree -> fix -> tests -> skeptic -> push -> babysit -> merge -> log
                     ^ |       |         |                 |
                     | +-------+---------+--- rejected ----+
                     |                      |
                     +----- once ------- retry ---- then ---> park -> log
```

- Each job is one Omega workflow. Its checkpoint is saved in `state/` after every step.
- After a crash, only the step that was running runs again, so every step must be safe to repeat.
- Each step adds timestamped JSON lines to `runs/steps.jsonl`, with the job id, step and attempt.

## How a fix is made

Each job has one worktree, `<worktreesFolder>/<job id>`, and one branch, `nightshift/<job id>`. NightShift records which worktrees it made and refuses to touch any other folder or branch. Git hooks are off for every git command.

Tirion always runs on its built-in Claude plan provider: NightShift sets `TIRION_BUILD_PROVIDER_PROFILE=claude_code` for it. Tirion only edits files. NightShift then checks the change and makes the commit itself. It never commits a change to `.github/`, a SonarQube settings file, a `sonar.*` or quality gate setting, a symbolic link or a nested repo.

| What happened | What NightShift does |
|---|---|
| Allowed changes | Commits them and goes on |
| No changes, a forbidden change, a timeout, or exit code 1 for any other reason | Uses up the attempt and gives Tirion the reason in the next one |
| Exit code 75, a usage limit, or a busy service | Logs a pause, waits until the reset time or for `waitSeconds`, then repeats the same attempt |
| Tirion missing, not signed in or wrongly configured, exit code 2 or 3 | Stops the crew with a message; the job resumes at the next start |

`runs/steps.jsonl` also gets each run's exit code, tokens, time, last lines of stderr and changed files. The usage limit wording comes from Tirion's documentation, not from a real case; correct it in `findUsageLimit` in `src/outcome.ts` if a logged message differs.

Every Tirion run has a unique id in its command line, saved in `state/` before it starts. After a crash, NightShift ends the process that carries that id, and the processes below it, before it resets the worktree. If it cannot check, it leaves the worktree alone and the job stays unfinished.

## Tests

The tests use a fake Tirion, a fake Claude Code, a fake SonarQube and temporary git repos. They never call an AI model or SonarQube. On Windows, some tests list processes and create a folder junction, so they fail in a sandbox that blocks either.

## Built with

Tirion builds the code, Omega runs the workflow, and Claude Code helped write the plan.

## License

[MIT](LICENSE)
