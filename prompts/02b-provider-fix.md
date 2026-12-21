# Prompt 2b: correction after the first live run

A live run with the real Tirion found two problems. Fix only these.

1. `--build-provider-profile claude_code` fails with exit code 1: `Build Provider profile "claude_code" is not defined in the admitted settings`. That option in prompt 2 was wrong. Remove it, and set the variable `TIRION_BUILD_PROVIDER_PROFILE=claude_code` for Tirion in the sandbox environment instead. This was tried by hand and works.
2. That error was treated as a bad attempt, so the job used both tries and was parked. A wrong Tirion configuration would park every job of the night. Treat configuration errors like this one as a setup problem that stops the crew and keeps the job resumable.

Update the tests, including one with the exact message above, and the README if needed. Run the build and coverage, then report. Do not run the real Tirion, add packages, edit PLAN.md, commit or push.
