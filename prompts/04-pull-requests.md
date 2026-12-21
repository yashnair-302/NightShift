# Prompt 4: real tests, push, pull request and merge

Read PLAN.md sections 3 to 6 and the code in src/. Show me a short plan first and wait for my OK. Then build this step only.

Replace two stubs with real ones: `TestRunner` and `PullRequests`. Leave the queue and skeptic stubs as they are. Add no new packages.

## Settings

- Add: the GitHub repo as `owner/name`, the full paths of `gh` and `docker`, the container name, the project folder inside the container, the test commands, the time limit for tests, and the largest change that may merge by itself (files and changed lines; 2 and 60 in the example).
- The test commands are a list. Each one is a list of arguments, never a shell text.
- Check on start, and explain what is wrong: `gh` is signed in as the owner of the repo; the repo is not archived and the login may push to it; its default branch is `baseBranch`; the push address of the target's `origin` is exactly this repo on github.com; Docker answers and the container is running.
- Remove variables that start with GH_, GITHUB_, SONAR, ANTHROPIC or CLAUDE from the environment of `gh`, `git` and `docker`. `gh` then uses its own saved login. Never put a token in an argument, an address or a log.

## Always the fork, never the original

The target is a fork, and `gh` can choose the original project by itself. Name the repo in every `gh` call. Before using a pull request, check that its base repo, head repo, base branch and head branch are the expected ones. Never open, change or comment on anything in another repo.

## The base branch

After a merge, the local base branch is old. Fetch, then start jobs and the scout from the fetched `origin/<baseBranch>` commit. Never change the target repo's own checked out branch or files.

## Tests, in the container only

The target is third-party code. It must never run on Windows.

- Send the files of exactly this commit into a new folder of this job inside the container, for example `git archive` into `tar` through `docker exec -i`. There is no git inside the container, and it shares no folder with Windows.
- Reuse the installed `node_modules` of the project folder. If the commit changes a `package.json` or lockfile, reject it with a clear reason; package updates come in a later step.
- Run the test commands at the same time. All must exit with 0. The example runs the type check and Jest in 3 shards.
- A failed test rejects the change. The reason holds the useful end of the output, limited in length, because Tirion gets it for the second try.
- Docker or the container not answering is a setup problem, not a failed test. A timeout rejects the change.
- It must be safe to repeat after a crash: first stop what is left of this job's earlier test run inside the container and remove its folder. Remove the folder at the end too. Never touch another folder, container or image, and never start or stop a container.

## Push and pull request

- Push only this commit to the job's fixed branch. Never force, never push to the base branch, and never push tags. If the remote branch holds a commit that is not ours, park the job.
- Reuse this job's open pull request if there is one, else open it. Doing this twice must not give two.
- The title and text come from code: the job's title, rule, file and issues, what checked it, and that NightShift made it. Put text from SonarQube in a code block, so it cannot mention people or add links. Add no co-author or "generated with" line.

## A change summary a person can verify

For every finished fix, code (not a model) writes a short summary: the file and lines, the issue it fixes, the removed and added lines, whether it is small (within the size limit), and the result of each check. For a large change, show only the first lines and say how many are left out. Put it in the pull request in a code block, and save it in the job's final state for the morning report. If the crew merged the change, also save the merge commit and how to undo it. Test this, also with a changed line that itself contains a code block mark.

## Checks

- Use the gate check from the last step for exactly this commit.
- Also read the other GitHub checks on this commit. One that failed rejects the change; one that is still running is waited for, within the same time limit. SonarQube's own check does not count, because the gate check decides. The fork has no active workflows today, so "no other checks" is fine.
- "The gate gave no result in time" is not something Tirion can fix. Park the job without a second try, with that reason. Do the same for any failure that no code change can fix.

## Merge

Add a setting `autoMerge`, true or false. It is required, and `false` in the example. While it is false the crew never merges anything: when every check has passed, it leaves the pull request open and parks the job with the reason "ready, waiting for a person to merge". Read the setting again right before a merge, so a restarted job follows the current value. Build and test the merge itself all the same.

Merge only if all of this is true, checked again right before the merge:

- `autoMerge` is true.
- `mayMergeAlone` is true (absent means no), and the change is within the size limit.
- The change is still allowed by the change policy.
- The pull request is open, has no conflict, and its head is exactly the commit that passed the tests, the skeptic and the gate.

Use a squash merge that GitHub refuses if the head changed (`gh pr merge --squash --match-head-commit`), with the author email from the settings and a message from code. Never use `--admin` or `--auto`.

- If a person must decide, leave the pull request open and park the job, with the reason. This is a normal result.
- If it was already merged, by us before a crash or by a person, treat it as merged. If a person closed it, park the job. Never open it again.
- After the merge, delete only this job's own remote branch.
- Save why a job was parked, and its pull request address, in its final state. The morning report will use them.

## Temporary problems

Network errors, GitHub's rate limit and 5xx do not use up an attempt. Wait and try again, a limited number of times, then leave the job unfinished so that the next start continues it. Being signed out is a setup problem.

## Tests

- Use small fake `gh` and `docker` programs and a real local bare git repo as `origin`. Tests never reach GitHub, SonarQube, Docker or an AI model. Let the address check be replaced in tests only.
- Crash tests: kill the crew after the push but before the pull request is saved, after the pull request is opened, and after the merge but before it is saved. Each restart must end with one pull request and one merge.
- Also cover: a pull request that belongs to the original project; a foreign commit on the branch; a head that changes just before the merge; a conflict; a pull request closed by a person; a change over the size limit; `autoMerge` false, also for a job that was started while it was true; `mayMergeAlone` false and absent; no gate result; a failing other check; a failed test whose reason reaches the second try; Docker not running; leftovers of an earlier test run; no secret in arguments, environments or logs; a second job that starts from the merged commit of the first.
- Avoid regular expressions that can become slow. The code must not add any new SonarQube issue.
- Everything must pass on Windows, with coverage above 80%.

Update the README and the example settings. Run the build, tests and coverage, then say exactly what passed and what did not. Do not run the real Tirion, Claude Code, `docker` or any `gh` command that changes something. Do not edit PLAN.md, commit or push.
