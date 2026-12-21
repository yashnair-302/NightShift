# NightShift

An overnight maintenance crew for one repository. It will fix technical debt, update packages and look after its own pull requests.

**Status:** the job workflow and crash recovery work. Every outside action (git, Tirion, tests, review, GitHub) is still a stub.

## Use

Needs Node 22.18 or later.

```
npm ci --ignore-scripts
npm run build
npm test
npm run coverage
node dist/main.js my-job "What the job does"
```

Running `node dist/main.js` without a job only resumes unfinished ones.

## How a job runs

```
claim -> worktree -> fix -> tests -> skeptic -> push -> babysit -> merge -> log
                      ^       |         |                 |
                      |       +---------+--- rejected ----+
                      |                     |
                      +---- once ------- retry ---- then ---> park -> log
```

- Each job is one Omega workflow. Its checkpoint is saved in `state/` after every step.
- After a crash, only the step that was running runs again, so every step must be safe to repeat.
- Each step adds timestamped JSON lines to `runs/steps.jsonl`, with the job id, step and attempt.

## Built with

Tirion builds the code, Omega runs the workflow, and Claude Code helped write the plan.

## License

[MIT](LICENSE)
