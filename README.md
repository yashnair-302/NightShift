# NightShift

An overnight maintenance crew for one repository. It will fix technical debt, update packages and look after its own pull requests.

**Status:** a shift runs a whole night: two scouts find SonarQube issues and package updates, the foreman orders them, and the jobs run one at a time from a queue on disk, each to a pull request, with tests in a container, the quality gate and an optional merge. The Skeptic, an AI model, reviews each change. The restart of a killed shift, the heartbeat, the summed costs and the morning report have worked in a real shift. The merge, the spending cap, the pauses that end with the shift, the rebuild of conflicting pull requests and the flaky test checks have still only been tested with stand-ins. **Keep `autoMerge` at `false` for now.**

On December 22 the real Skeptic was tried on 8 changes: 4 real ones, of which it approved 3 and sent 1 to a person, and 4 planted bad ones, which were all refused, 2 by the rules in code and 2 by the agent. One complete live job also ran with the Skeptic that day: the first attempt was lost to a refused shell command, the second passed the tests, the Skeptic and the quality gate, and its pull request waits for a person.

Also on December 22 a real shift of 38 minutes ran 17 jobs with the dependency scout, the foreman and the queue: 16 pull requests with passed tests and gate, one update refused by the change policy, nothing merged. This was before the Skeptic existed.

A later real shift of 34 minutes was killed in the middle of a fix, started again with the same end time, and ended by itself. This was before conflicting pull requests were rebuilt and flaky test checks existed.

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
node dist/main.js shift settings.json --until 06:00
node dist/main.js report settings.json
```

The first `main.js` command finds jobs, the second runs one, the third looks at the pull requests that are waiting, the fourth runs a whole night (see [The shift](#the-shift)), and the fifth writes the latest shift's report again (see [The morning report](#the-morning-report)).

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
| `scoutModel` | Model of the debt scout, the dependency scout, the foreman and the reporter |
| `babysitterModel` | Model of the pull request babysitter |
| `skepticModel` | Model of the Skeptic |
| `authorName`, `authorEmail` | Author of the crew's commits |
| `gateTimeLimitSeconds` | Longest wait for the quality gate and the other GitHub checks of one commit |
| `githubRepo` | The fork, as `owner/name` |
| `ghExecutable`, `dockerExecutable` | Full paths of the GitHub CLI and Docker |
| `containerName` | The running container for the tests |
| `containerProjectFolder` | Folder in the container that holds the project's `node_modules` |
| `testCommands` | List of commands, each a list of arguments. They run at the same time, without a shell |
| `testTimeLimitSeconds` | Longest time for the tests |
| `installTimeLimitSeconds` | Longest time for one npm install in the container: the dependency scout's, a lockfile, or the tests' install after a package change |
| `idleWaitSeconds` | How long the shift waits before it looks for work again when there is none |
| `flakyCheckSeconds` | Shortest time between the starts of two flaky test checks, `0` for none (see [Flaky test checks](#flaky-test-checks)) |
| `maxShiftUsd` | Spending cap of one shift in US dollars, an estimate at list prices (see [The spending cap](#the-spending-cap)) |
| `maxMergeFiles`, `maxMergeLines` | Largest change that may merge by itself. Added and removed lines both count |
| `autoMerge` | `false`: the crew never merges. It is read again right before each merge |

Before a run, NightShift checks that `gh` is signed in as the owner of the fork and may push, that the fork is not archived and its default branch is `baseBranch`, that the target's `origin` is exactly the fork, and that the container is running. `gh`, git and Docker get no variable that starts with `GH_`, `GITHUB_`, `SONAR`, `ANTHROPIC` or `CLAUDE`; `gh` uses its own saved login.

A public SonarQube project needs no token. For a private one, set the environment variable `SONAR_TOKEN`. NightShift does not read `.env` by itself; `node --env-file=.env dist/main.js ...` does. The token is only sent to `https://sonarcloud.io`, in a header. It is never logged or saved, and git, Tirion and Claude Code do not get it.

The scout writes job files, and you can write your own. A job file holds an `id` (lowercase letters, digits and dashes), a `title` for the commit, and `instructions`, the full task text for Tirion:

```json
{ "id": "my-job", "title": "Fix one thing", "instructions": "What to fix, and where" }
```

It may also hold `file`, `rule`, `sonarType` and `issues` (a list of `{ "line": 1, "message": "..." }`) for the pull request text, and `mayMergeAlone`. Without `"mayMergeAlone": true`, a person must merge the change. The scouts also write `risky` and `package`; only a job with a `package` may change the package files. A job file with `replaces` is refused, because only a shift decides which pull request a job replaces.

## How the scout finds jobs

`scout` reads the open issues of the main branch and makes one job per file and rule: bugs and vulnerabilities first, then code smells. It drops files that the fixer may not change or that are not in the base branch. A Claude agent without tools then decides which of the rest are safe to fix unattended. It can only leave jobs out; code checks its answer.

The output folder gets one `<job id>.json` per job, and `skipped.json` with the order of the jobs and the reason for each one left out. A repeat replaces only the scout's own files.

- SonarQube's last scan must be of the latest commit of the base branch on GitHub, or the line numbers could be wrong. If not, the `scout` command stops with exit code 2, and the shift waits and tries again later.
- What the agent leaves out as risky still becomes a job, at the end of the queue, which a person must merge. What the change policy forbids does not. `skipped.json` lists these jobs under `riskyForPerson`, and they get no job file.
- A job for a file that is not JavaScript or TypeScript gets `"mayMergeAlone": false`, because the target's tests do not cover it. A person must merge it.
- The same file and rule always get the same job id. If an issue comes back after its job finished, the crew sees the job as done.
- An invalid answer gets one more try, then the scout fails with exit code 1. A usage limit is waited out.

The agent runs on the signed-in Claude plan, never on an API key. The wording of Claude Code's own errors has not been checked against a real failure; correct it in `src/claude-provider.ts` or `src/outcome.ts` if a logged message differs.

## How the dependency scout finds jobs

The target's packages are third-party code, so npm only ever runs in the container. The dependency scout works from the root `package.json` and `package-lock.json` of the fetched base commit, in its own folder, `/tmp/nightshift-deps-scout`. Other package files are left alone.

- If the base commit's lockfile is the one in `containerProjectFolder`, the installed packages are linked. If not, `npm ci --ignore-scripts` installs them in the scout's own folder. `containerProjectFolder` is never changed.
- It reads `npm outdated --json`, `npm audit --json` (both end with 1 when they find something, which is fine) and each new version's release date with `npm view <name> time --json`.
- Code decides the facts: direct or not, patch, minor or major (below 1.0.0 a minor step counts as major), whether the update fixes a known vulnerability and how severe it is, and the release age. The version to update to is the one npm audit names as the fix, else the newest within the range in `package.json`, else the latest.
- A Claude agent without tools reads those facts and says, per package, whether the update looks safe or needs a person. It can only make a job stricter. Without a usable answer, a person must merge every update.

| Case | What happens |
|---|---|
| Patch or minor update, called safe, at least 7 days old | A job that may merge by itself |
| Major update, or not called safe | A job for a person to merge |
| Release younger than 7 days, or of an unknown date | Skipped tonight, unless it fixes a known vulnerability |
| A prerelease, or a range in `package.json` that is not a plain version | Skipped |
| Vulnerable packages that are not direct | One job that updates only the lockfile, for a person to merge |
| ... that npm can fix only with a major update of a direct package | Skipped, with that reason |

The shift writes the jobs and the skipped packages with their reasons to `state/scouts/dependencies/`, like the debt scout's output. A job id holds the package and its new version, so a finished update is not made again, and a newer version gets a new job.

## How a package job changes code

- Tirion changes the version in `package.json`, and any code the update needs. Its task names the old and new version and the facts, and tells it not to run npm.
- Code then sends exactly that `package.json` and the old lockfile to a new folder in the container, runs `npm install --package-lock-only --ignore-scripts` there, and takes only `package-lock.json` back, which goes into the same commit. Nothing else comes back from the container.
- The lockfile job runs `npm audit fix --package-lock-only --ignore-scripts` in the same way, without Tirion, and its pull request says so. If its tests fail, it is parked for a person without a second try.
- The change policy still refuses every other forbidden change. A package file may change only in a package job: a package update may change the root `package.json`, and there only the version of its own package, and `package-lock.json`; the lockfile job may change only `package-lock.json`.
- When a commit changes the package files, the tests run `npm ci --ignore-scripts` in the job's own folder, within `installTimeLimitSeconds`, instead of linking the installed packages.
- If the tests fail after an update, the babysitter and Tirion get the second try, as for any job.

## The foreman and the queue

The foreman merges both scouts' jobs into one queue, in these groups:

1. Vulnerable packages, the most severe first
2. SonarQube bugs and vulnerabilities
3. Patch and minor updates
4. Code smells
5. Major updates and the lockfile job
6. Fixes that the debt scout thought risky, for a person

A Claude agent may change the order inside a group, and hold a job back for tonight when it touches the same file as another job. Code checks its answer: every job exactly once, and no job in another group. A wrong or missing answer means the plain order. The log says what it changed.

The queue is `state/queue.json`, always replaced in one move. Each job in it is queued, running, finished or skipped, with a reason. The `claim` step marks a job running; after a crash, a running job continues from its checkpoint before anything else. A job id that finished, also in an earlier night, is never queued again. If the queue file is broken, the shift stops with exit code 2; move the file away, and the checkpoints still tell which jobs finished.

## The shift

```
node dist/main.js shift settings.json --until 06:00
node dist/main.js shift settings.json --until 2026-12-23T06:00
```

`--until` takes the next time the clock shows `HH:MM`, or a full date and time.

- It checks the setup once, then runs both scouts, the foreman and the jobs, one at a time.
- When the queue is empty, and after a merge, it runs the scouts again. If SonarQube has not scanned the latest base commit yet, the debt scout tries again after each job and each wait. If there is still nothing to do, it waits `idleWaitSeconds` and looks again.
- A scout that fails keeps its last list for the same base commit, and the failure is logged. A job that stops with an error is skipped, and queued again after the next wait.
- It starts no new job after the end time; a job that is running then may finish. At the end it runs the pull request recheck of `babysit`.
- An agent is asked again only when its facts changed, and npm at most once an hour for the same base commit. Otherwise the last answer is used, so waiting without news costs nothing. A failed look at npm is not remembered: the next look tries again.
- A setup problem stops the shift with exit code 2 and a message, after the report is written.
- A usage limit pauses the shift until the reset. A pause that would last past the end time ends there: the job stays unfinished, loses no attempt and continues in the next shift, and this shift ends normally. A single job has no end time and waits as long as it takes.

### One shift, one folder

`state/shift.json` holds the start, the end time and whether the shift finished. Its log and its report are in a folder of their own, such as `runs/2026-12-22T22-00/`. Where this page says `runs/steps.jsonl`, a shift writes to `steps.jsonl` in that folder instead.

After a crash, start `shift` with the same end time, best written as a full date and time. It continues the same shift, with the same folder, start and spending, and logs how long it was gone. If the earlier shift finished or had another end time, a new one starts.

The log and the report may be published, so the home folder is written as `~` in both.

### Conflicting pull requests

After a person merges one update, others that change the same lockfile conflict. At its start and for every new commit of the base branch, the shift looks at the open pull requests of its finished jobs, before it plans the queue. This has still only been tested with stand-ins so far.

- One is rebuilt only if GitHub says that it conflicts, it is still open, and its head is the commit that the crew pushed last. If a person pushed to it, it is left alone.
- The rebuild is the scouts' new job for the same file and rule, or for the same package, so it has today's line numbers and versions. If the scouts no longer find the work, nothing changes and the report says that the pull request can be closed. If a scout skipped it, the report gives the reason.
- The new job is called `<first job id>-r2`, then `-r3`. It has its own worktree, branch and pull request, and goes through every step. An id that would get longer than 100 characters is cut and gets a short hash.
- The old pull request is closed only after the new one passed its tests, the Skeptic without a rejection, the gate and the other GitHub checks, and has no conflict itself. One that only waits for you to merge counts as good. Right before that, the shift checks again that the old one is open and holds the crew's commit. It gets one comment, "Replaced by #2, because this one conflicted with the base branch." No branch is deleted or force-pushed.
- If the new job is parked for another reason, the old pull request stays open. The same base commit is never tried twice.
- After a crash, a repeat finds the new pull request, the comment and the closing that are already there. `state/rebuilds.json` lists the old pull requests that need no look any more.

### Flaky test checks

When the scouts found nothing to do, the shift runs the target's tests on the latest base commit again, in the container and in the same way as for a job. It uses no model, so it goes on after the spending cap is reached. This has still only been tested with stand-ins so far.

- A check starts at most once every `flakyCheckSeconds`, also across a restart. It counts towards the wait for new work.
- It starts only if it would end before the shift does, at its longest: `testTimeLimitSeconds`, `installTimeLimitSeconds` and 20 minutes for the container's folder. With the example settings that is 40 minutes, so a short rehearsal runs none.
- If the base commit has another lockfile than `containerProjectFolder`, its packages are installed in the check's own folder first.
- `state/flaky-tests.json` counts for each commit and command how often it passed and failed, over all shifts, with the end of the last 3 failures. It keeps the last 20 commits. A command that did both on one commit is flaky; one that always failed is broken.
- A container that is gone stops the shift, as in a job. A check during which it was restarted, or whose packages could not be installed, counts for nothing.

### The heartbeat

Every 10 minutes, one line in the log and on the console says what is going on, how many jobs are done and queued, and what the models cost so far. It also beats during a long step and a pause. If it fails, the shift goes on.

### The spending cap

The Claude plan is not billed per request, so every cost here is **an estimate at list prices**, as Tirion and Claude Code report it. Failed runs count too. A run that reported no number counts as "cost unknown"; the log and the report say how many there were, and no price is guessed. A cost above zero that would round to `$0.00` is shown as `under $0.01`.

`maxShiftUsd` is checked before each new job and before the scouts, the foreman and the reporter ask a model. Once it is reached, no new job starts. A job that is running may finish, so **the sum can go over the cap by about one job**. Then the shift waits for its end time without using a model, and still rechecks the pull requests and writes the report.

## The morning report

Every shift ends with `report.md` in its folder, also when a setup problem stops it. `node dist/main.js report settings.json` writes it again from the files on disk, also after a crash. That asks no model and no service.

| Section | What it says |
|---|---|
| At a glance | Start, end, time run, jobs and the estimated cost |
| Needs you | Open pull requests, as "ready to merge" or "look first" with the reasons, then the parked jobs |
| Merge in this order | The open pull requests, the ones ready to merge first and vulnerable packages first in each group, and which ones conflict |
| Merged | What was merged, and how to undo it |
| Rebuilt pull requests | One line for each one that conflicted: rebuilt, replaced, already fixed, or not possible and why. Left out if there was none |
| Rejected | What the rules in code and the Skeptic refused, and why |
| Fixed on the second try | What failed first, its likely cause, and the result |
| Went wrong | Crashes, pauses, timeouts, failures, and gaps of more than 15 minutes in the log |
| Flaky tests | How often the same tests ran again, which command was flaky or broken and the end of one failure, or why no check ran |
| Left out | Skipped and held back work, by reason |
| Numbers | Issues and vulnerable packages at the start and the end, tokens and estimated cost per role, time per job |

- "Ready to merge" means that the tests and the gate passed, the Skeptic approved exactly this commit, code found no fact for a person, there is no conflict, and the pull request still holds the commit that the crew checked. Everything else is "look first".
- The merge order is tried with `git merge-tree` in the target repo. No branch and no worktree changes.
- What is not known is called that.
- Code writes everything except one short paragraph at the top, by the reporter, an AI model without tools. Code drops it if it is too long or holds a number, job id or link that is not in the facts. The reporter is asked once; if there is no paragraph, the report says why.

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

Tirion always runs on its built-in Claude plan provider: NightShift sets `TIRION_BUILD_PROVIDER_PROFILE=claude_code` for it. Tirion only edits files, and it runs without a shell (`--deny-tool shell`): a shell command is refused and Tirion goes on, instead of losing the attempt. NightShift then checks the change and makes the commit itself. It never commits a change to `.github/`, a SonarQube settings file, a `sonar.*` or quality gate setting, a symbolic link or a nested repo, nor one that hides an issue or weakens the tests (see [The Skeptic](#the-skeptic)).

| What happened | What NightShift does |
|---|---|
| Allowed changes | Commits them and goes on |
| No changes, a forbidden change, a timeout, or exit code 1 for any other reason | Uses up the attempt and gives Tirion the reason in the next one |
| Exit code 75, a usage limit, or a busy service | Logs a pause, waits until the reset time or for `waitSeconds`, then repeats the same attempt |
| Tirion missing, not signed in or wrongly configured, exit code 2 or 3 | Stops the crew with a message; the job resumes at the next start |

`runs/steps.jsonl` also gets each run's exit code, tokens, time, last lines of stderr and changed files. The usage limit wording comes from Tirion's documentation, not from a real case; correct it in `findUsageLimit` in `src/outcome.ts` if a logged message differs.

Every Tirion run has a unique id in its command line, saved in `state/` before it starts. After a crash, NightShift ends the process that carries that id, and the processes below it, before it resets the worktree. If it cannot check, it leaves the worktree alone and the job stays unfinished.

## How a fix is tested

The target's code never runs on this machine. NightShift sends the files of exactly the fix's commit to a new folder, `/tmp/nightshift-<job id>`, in the container, links the installed `node_modules` there and runs the test commands at the same time. All must exit with 0. The container needs `sh`, `tar`, `tr`, `grep`, `sleep`, `cat`, `npm` and `/proc`.

- A failed test or a timeout rejects the fix, and the end of the output goes to Tirion for the second try.
- A commit that changes the package files installs them first with `npm ci --ignore-scripts` instead of linking them. A package file change that the job may not make is rejected.
- If Docker or the container does not answer, the crew stops and the job resumes at the next start.
- Before and after each run, NightShift ends the processes that carry this job's marker and removes this job's folder. It never starts or stops a container.

## The Skeptic

Two parts look for a reason to refuse a change: rules in code, which no model can overrule, and a Claude agent without tools.

The rules are part of the change policy, so they hold before the commit, again before the agent is asked, and again before a merge. They count words in each changed file before and after, without a parser, and refuse a change that:

- adds `NOSONAR`, `@ts-ignore`, `@ts-nocheck`, `@ts-expect-error`, `eslint-disable`, `istanbul ignore`, `c8 ignore`, `v8 ignore`, `# noqa` or `# type: ignore`. Moving or removing one is fine;
- deletes a test file, unless a new test file has the same content;
- disables tests, for example with `.skip`, `.only`, `xit` or `pytest.mark.skip`;
- leaves fewer tests in a test file than before.

Code also collects facts. They do not refuse the change, but a person must merge it: a changed test, compiler or lint configuration, fewer assertions, a changed test file that the job is not about, an updated package that is no longer imported anywhere, and a diff that was too long to show in full.

After the tests passed, the agent gets the job, the whole diff since the base commit, the facts, the result of the tests and, on a second try, the first failure. Lockfiles are left out of the diff, with a note of how many lines changed.

| Verdict | What happens |
|---|---|
| `approve` | The job goes on |
| `person` | The job goes on to the pull request, which says why, and never merges by itself |
| `reject` | Tirion gets the reason and its second try. A second rejection parks the job |

- After two unusable answers, or if Claude Code fails, nobody has reviewed the change, so it counts as `person`. A usage limit or a lost connection is waited out.
- The verdict, the reason and the facts of both tries are in the job's final state, in the change summary and in `runs/steps.jsonl`.
- The crew merges only with an approval of exactly the commit in the pull request, and without facts. An approval never overrules the tests, the gate, a rule in code or `mayMergeAlone`.

## Pull requests and merging

Every `gh` call names the fork, and a pull request is used only if its repos and branches are the expected ones. NightShift pushes one commit to `nightshift/<job id>`, never by force. It parks the job if that branch holds someone else's commit or if a person closed the pull request. It closes a pull request itself only when a rebuild replaces it (see [Conflicting pull requests](#conflicting-pull-requests)).

Code, not a model, writes the text of the pull request: the changed lines, the size and the result of each check, in a code block. The job's final state in `state/` holds the same summary, the reason if it was parked, the pull request's address, and the merge commit with how to undo it.

A failed GitHub check rejects the fix. SonarQube's own check is left out, because the gate check decides. The crew merges only if `autoMerge` and `mayMergeAlone` are true, the Skeptic approved the commit and code found no fact for a person, the change is small and allowed, there is no conflict, and the pull request still holds exactly the checked commit. Otherwise it stays open for a person. After a merge, only the job's own branch on GitHub is deleted.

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

The tests use fakes for Tirion, Claude Code, SonarQube, `gh`, Docker and npm inside the fake container, and temporary git repos with a local `origin`. They never reach an AI model, npm's registry, SonarQube, GitHub or a container, so the scripts that run inside the container are not covered. On Windows, some tests list processes, create a folder junction or make git start its own `sh.exe`, so they fail in a sandbox that blocks any of these.

## Built with

- **Tirion** wrote the code of this project and writes every fix of the crew.
- **Omega** runs the crew's agents and workflows.
- **SonarQube Cloud** finds the debt and decides with its quality gate.
- **Claude Code** wrote the project plan and the task descriptions for Tirion, reviewed and tested the results, ran the live tests, made the commits and helped with the video. The crew's agents also run through it on the Claude plan.
- **Docker** runs the target's code.
- **Claude models**: Opus 5.5 and 5.6 in Tirion for building, Sonnet 5.5 for the fixes and the Skeptic, Haiku 5.5 for the other agents.

## License

[MIT](LICENSE)
