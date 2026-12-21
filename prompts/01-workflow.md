# Prompt 1: job workflow and crash recovery

Read PLAN.md, especially sections 2 to 5. Show me a short plan first and wait for my OK, then build step 1 only. omega-core is not installed yet: install it in this project and read its type files from node_modules.

Set up a TypeScript project for Node 22.18 or later:

- Use @future-agi/omega-core 1.8.3. Never install anything from the @omega scope.
- The only other packages allowed are development ones: typescript, vitest, @vitest/coverage-v8 and @types/node. Install with --ignore-scripts.
- Vitest with coverage in lcov format, strict TypeScript, npm scripts for build, test and coverage.
- MIT LICENSE, a short README, .env.example with empty values, and a .gitignore covering node_modules, dist, coverage, .env and state.

Then build the job workflow from section 3 as one Omega workflow per job, with stub steps for now:

- Save a checkpoint after every step: write a temporary file, then rename it.
- On start, resume an unfinished job from its checkpoint.
- Write a timestamped log line for each step to runs/, with job id, step and attempt.
- Keep all external calls behind small interfaces so tests can replace them.

Write a test that starts a job in a child process, kills it during the fix step, restarts it, and proves that finished steps did not run again. It must pass on Windows.

Keep functions small and test coverage above 80%. Run the build and tests, then say exactly what passed and what did not. Do not edit PLAN.md. Do not commit or push.
