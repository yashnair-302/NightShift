# Prompt 2c: make the quality gate pass

SonarQube scanned commit e74121c and the quality gate failed: the security rating on new code is B and must be A. Fix these four issues properly:

- `src/git.ts:32`, typescript:S4036: `git` is started by name, so Windows searches PATH for it.
- `test/fixtures/fake-tirion.ts:77` and `test/target-repo.ts:13`, typescript:S4036: the same in the tests.
- `src/outcome.ts:87`, typescript:S8786: a regular expression can become very slow on some input.

For git, add a `gitExecutable` setting with a full path, check it on start like the other settings, and use it for every git command. The tests may find git once, in one shared helper, and must then use its full path.

For the regular expression, keep the same behaviour and add a test with long, awkward input.

Do not use NOSONAR, exclusions, or any change to SonarQube settings. Update the example settings and the README. Run the build and coverage, then report. Do not run the real Tirion, add packages, edit PLAN.md, commit or push.
