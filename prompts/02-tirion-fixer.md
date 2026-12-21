# Prompt 2: real worktrees and real Tirion fixes

Read PLAN.md sections 3 to 6 and the code in src/. Show me a short plan first and wait for my OK. Then build this step only.

Replace two stubs with real ones: `Worktrees` and `Fixer`. Leave the queue, tests, skeptic and pull request stubs as they are. Add no new packages.

## Job and settings

- Give a job `instructions`: the full task text for the fixer. The rule, file, line and message of an issue will go in here later.
- Read settings from a JSON file whose path is given on the command line: target repo path, worktrees folder, base branch, Tirion executable, model, effort and time limit. Check them on start and explain what is wrong. Commit an example file with placeholder paths.

## Worktrees

- Use one git worktree and one fixed branch name per job, created from the base branch.
- `prepare` must be safe to repeat, including after a crash halfway through it.
- Only ever reset, clean or remove a folder that is inside the configured worktrees folder and belongs to this job. Never touch the target repo's own working files.
- Turn git hooks off for every git command, because the target repo is third-party code.

## Fixer

- Run Tirion through Omega's `SubagentSupervisor`, with the task on stdin, `inheritEnv: false`, and only the variables listed in PLAN.md section 5 passed by name. Never pass a variable that starts with ANTHROPIC, CLAUDE, GH_, GITHUB_ or SONAR.
- Arguments: `--prompt`, `--cd <worktree>`, `--access workspace`, `--prompt-permission-mode fail-on-ask`, `--timeout`, `--format result-json`, `--build-provider-profile claude_code`, `--build-base-model claude-sonnet-5-5`, `--reasoning-effort medium`. The model and effort come from the settings.
- Before each run, reset the job's worktree to `resetTo`.
- Tell Tirion to edit files only: no package installs, no tests, no commits. On a retry, include why the last attempt was rejected.
- Our code makes the commit, with a fixed author, only from files inside the worktree. Never commit a change to `.github/`, a SonarQube settings file or a quality gate setting.
- Log the tokens used, the time taken and the files changed.

## What can go wrong

Treat these differently, and test each one:

- **Success with changes:** commit and continue.
- **A bad attempt** (no files changed, a forbidden file changed, timeout, or exit code 1 for a reason in the task): this uses up the attempt, with a clear reason. It must not leave the job stuck, repeating forever on every restart.
- **A temporary problem** (exit code 75, or a usage limit): this does not use up the attempt. Pause the job, log the pause and the reason, wait, then run the same step again. Make the wait time a setting. If the text gives a reset time, use it. A restart during the wait must also work.
- **A setup problem** (Tirion missing, not signed in, exit code 2 or 3): stop the crew with a clear message. Never fall back to an API key or another model.

I don't know the exact text of a usage limit message. Keep that check in one small function, and log the raw exit code and the last lines of stderr so we can correct it.

## Killed while Tirion is running

If our process is killed, Tirion may keep running on Windows and still edit the worktree. After a restart, make sure the earlier Tirion process for this job has ended before resetting the worktree. Save enough to recognise that exact process, and never stop a process that only happens to reuse the same id.

## Tests

- Use a small fake Tirion program (a Node script), so tests never call an AI model.
- Use real temporary git repos for the worktree tests.
- Add a crash test that kills the crew while the fake Tirion is still running, restarts it, and proves that only one fix ends up committed.
- Everything must pass on Windows, with coverage above 80%.

Update the README. Run the build, tests and coverage, then say exactly what passed and what did not. Do not run the real Tirion, edit PLAN.md, commit or push.
