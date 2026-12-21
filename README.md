# NightShift

An overnight maintenance crew for one repository. It will fix technical debt, update packages and look after its own pull requests.

**Status:** jobs run from the scout to a pull request, with tests in a container, the quality gate and an optional merge. The skeptic is still a stub that always says yes, so **nobody reviews a change yet. Keep `autoMerge` at `false` until the skeptic is real.** On December 22 a real run opened its first pull request on the fork, with the tests in the container and the SonarQube gate passed. The merge itself has still only been tested with stand-ins.

## Use

Needs Node 22.18 or later, git, Tirion and Claude Code, both signed in to a Claude plan, the GitHub CLI signed in as the owner of the fork, and Docker with a running container that holds the target and its installed packages.

```
npm ci --ignore-scripts
npm run build
npm test
npm run coverage
node dist/main.js scout settings.json jobs
node dist/main.js settings.json jobs/<job id>.json
node dist/main.js babysit settings.json
```

The first `main.js` command finds jobs, the second runs one, and the third looks at the pull requests that are waiting.

Without a job file, it only resumes unfinished jobs. The exit code is 0 when every job finished, 1 when one did not, and 2 when something needs you, such as a wrong setting or a missing sign-in.

Copy `settings.example.json` to `settings.json` (git ignores it) and fill it in:

| Setting | Meaning |
|---|---|
| `targetRepo` | Full path of the repo to work on |
| `worktreesFolder` | Full path of a folder for the job worktrees, outside the target repo |
| `baseBranch` | Default branch of the fork. Each job starts from its latest commit on GitHub |
| `gitExecutable` | Full path of git, used for every git command. In PowerShell, `(Get-Command git).Source` shows it |
| `tirionExecutable` | Full path of Tirion |
| `model`, `effort` | What Tirion runs on |
| `timeLimitSeconds` | Longest time for one Tirion run |
| `waitSeconds` | Wait after a temporary problem that names no reset time |
| `sonarProjectKey` | Key of the target's project on SonarQube Cloud |
| `claudeExecutable` | Full path of Claude Code. On Windows this must be `claude.exe` itself, in `node_modules\@anthropic-ai\claude-code\bin` of an npm install, not `claude.cmd` |
| `scoutModel` | Model of the debt scout |
| `babysitterModel` | Model of the pull request babysitter |
| `authorName`, `authorEmail` | Author of the crew's commits |
| `gateTimeLimitSeconds` | Longest wait for the quality gate and the other GitHub checks of one commit |
| `githubRepo` | The fork, as `owner/name` |
| `ghExecutable`, `dockerExecutable` | Full paths of the GitHub CLI and Docker |
| `containerName` | The running container for the tests |
| `containerProjectFolder` | Folder in the container that holds the project's `node_modules` |
| `testCommands` | List of commands, each a list of arguments. They run at the same time, without a shell |
| `testTimeLimitSeconds` | Longest time for the tests |
| `maxMergeFiles`, `maxMergeLines` | Largest change that may merge by itself. Added and removed lines both count |
| `autoMerge` | `false`: the crew never merges. It is read again right before each merge |

Before a run, NightShift checks that `gh` is signed in as the owner of the fork and may push, that the fork is not archived and its default branch is `baseBranch`, that the target's `origin` is exactly the fork, and that the container is running. `gh`, git and Docker get no variable that starts with `GH_`, `GITHUB_`, `SONAR`, `ANTHROPIC` or `CLAUDE`; `gh` uses its own saved login.

A public SonarQube project needs no token. For a private one, set the environment variable `SONAR_TOKEN`. NightShift does not read `.env` by itself; `node --env-file=.env dist/main.js ...` does. The token is only sent to `https://sonarcloud.io`, in a header. It is never logged or saved, and git, Tirion and Claude Code do not get it.

The scout writes job files, and you can write your own. A job file holds an `id` (lowercase letters, digits and dashes), a `title` for the commit, and `instructions`, the full task text for Tirion:

```json
{ "id": "my-job", "title": "Fix one thing", "instructions": "What to fix, and where" }
```

It may also hold `file`, `rule` and `issues` (a list of `{ "line": 1, "message": "..." }`) for the pull request text, and `mayMergeAlone`. Without `"mayMergeAlone": true`, a person must merge the change.

## How the scout finds jobs

`scout` reads the open issues of the main branch and makes one job per file and rule: bugs and vulnerabilities first, then code smells. It drops files that the fixer may not change or that are not in the base branch. A Claude agent without tools then decides which of the rest are safe to fix unattended. It can only leave jobs out; code checks its answer.

The output folder gets one `<job id>.json` per job, and `skipped.json` with the order of the jobs and the reason for each one left out. A repeat replaces only the scout's own files.

- SonarQube's last scan must be of the latest commit of the base branch on GitHub, or the line numbers could be wrong. If not, the scout stops with exit code 2.
- A job for a file that is not JavaScript or TypeScript gets `"mayMergeAlone": false`, because the target's tests do not cover it. A person must merge it.
- The same file and rule always get the same job id. If an issue comes back after its job finished, the crew sees the job as done.
- An invalid answer gets one more try, then the scout fails with exit code 1. A usage limit is waited out.

The agent runs on the signed-in Claude plan, never on an API key. The wording of Claude Code's own errors has not been checked against a real failure; correct it in `src/claude-provider.ts` or `src/outcome.ts` if a logged message differs.

## The quality gate

`createGateCheck` in `src/gate.ts` waits for the gate of a pull request. It accepts a result only if SonarQube analysed exactly the wanted commit, and checks the commit again after reading. A missing pull request, an older commit or the status `NONE` means waiting. When the time is up, the job is parked without a second try; the check never passes without a result.

A passed gate can still come with small new issues. They are read together with the gate, for the same commit, and listed in the change summary and the job's final state. They do not reject the change.

## How a job runs

```
claim -> worktree -> fix -> tests -> skeptic -> push -> babysit -> merge -> log
                     ^ |       |         |                 |
                     | +-------+---------+--- rejected ----+
                     |                      |
                     +----- once ------- retry ---- then ---> park -> log
```

A push or merge that needs a person, and any failure that no code change can fix, goes to `park` without a second try.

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

## How a fix is tested

The target's code never runs on this machine. NightShift sends the files of exactly the fix's commit to a new folder, `/tmp/nightshift-<job id>`, in the container, links the installed `node_modules` there and runs the test commands at the same time. All must exit with 0. The container needs `sh`, `tar`, `tr`, `grep`, `sleep` and `/proc`.

- A failed test or a timeout rejects the fix, and the end of the output goes to Tirion for the second try.
- A change to a `package.json` or lockfile is rejected; package updates come later.
- If Docker or the container does not answer, the crew stops and the job resumes at the next start.
- Before and after each run, NightShift ends the processes that carry this job's marker and removes this job's folder. It never starts or stops a container.

## Pull requests and merging

Every `gh` call names the fork, and a pull request is used only if its repos and branches are the expected ones. NightShift pushes one commit to `nightshift/<job id>`, never by force. It parks the job if that branch holds someone else's commit or if a person closed the pull request.

Code, not a model, writes the text of the pull request: the changed lines, the size and the result of each check, in a code block. The job's final state in `state/` holds the same summary, the reason if it was parked, the pull request's address, and the merge commit with how to undo it.

A failed GitHub check rejects the fix. SonarQube's own check is left out, because the gate check decides. The crew merges only if `autoMerge` and `mayMergeAlone` are true, the change is small and allowed, there is no conflict, and the pull request still holds exactly the checked commit. Otherwise it stays open for a person. After a merge, only the job's own branch on GitHub is deleted.

Network errors and GitHub's rate limit are waited out up to four times without using up an attempt. After that the job stays unfinished and continues at the next start.

## The babysitter

When the tests, the quality gate or another GitHub check rejects the first try, a Claude agent without tools reads the job, the diff and the reason, and briefs Tirion for the second try. It is not asked after a failure of Tirion itself or a rejection by the skeptic.

- Tirion gets the full reason from code first, then the brief, marked as advice. The second fix goes through the same checks as the first.
- If the agent says that a person must decide, the job is parked with its cause as the reason.
- After two unusable answers, or if Claude Code fails, the second try goes on with the reason from code alone, and `runs/steps.jsonl` says why. A usage limit or a lost connection is waited out.
- The brief and the new attempt number are saved together, so a crash never gives an extra try.

The job's final state holds the first failure, the brief and what the second try changed. The change summary shows them under "What went wrong first", with the agent's words marked as such.

`babysit` looks at the pull request of every finished job: merged, closed or open, and for an open one whether it conflicts with the base branch, still holds the commit that the crew pushed last, and passes the gate. It reads the gate once, for the current head, and does not wait for a result. It only reads, and it changes no job. It prints one line for each and writes `state/pull-requests.json`. The exit code is 1 if one could not be read, and 2 if something needs you, such as a missing sign-in.

## Tests

The tests use fakes for Tirion, Claude Code, SonarQube, `gh` and Docker, and temporary git repos with a local `origin`. They never reach an AI model, SonarQube, GitHub or a container, so the scripts that run inside the container are not covered. On Windows, some tests list processes, create a folder junction or make git start its own `sh.exe`, so they fail in a sandbox that blocks any of these.

## Built with

Tirion builds the code, Omega runs the workflow, and Claude Code helped write the plan.

## License

[MIT](LICENSE)
