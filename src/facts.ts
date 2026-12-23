import type { ChangeReader } from "./diff.ts";
import { updatesOf, type Job } from "./job.ts";
import { countAssertions, isInstalled, isTestFile } from "./test-words.ts";
import { plainLine } from "./text.ts";

const MISSING = "000000";
const MOST_FACTS = 20;

const TOOLS = new Set(["babel", "cypress", "eslint", "jest", "karma", "playwright", "vite", "vitest"]);
const TOOL_FILES = ["config", "setup", "workspace"];
const NAMES = new Set([
  "pytest.ini", "setup.cfg", "conftest.py", "tox.ini", "pyproject.toml", "mypy.ini", "ruff.toml", ".coveragerc", "tslint.json", "biome.json",
  ".golangci.yml", ".golangci.yaml", "clippy.toml", ".clippy.toml", "rustfmt.toml", "phpunit.xml", "phpunit.xml.dist", "phpstan.neon", "phpstan.neon.dist", "psalm.xml",
  ".rubocop.yml", ".rspec", "checkstyle.xml", "spotbugs-exclude.xml", "directory.build.props", "directory.build.targets", ".flake8", ".pylintrc", "noxfile.py",
]);
const STARTS = [".eslintrc", ".eslintignore", ".babelrc", ".mocharc"];

/** Whether a file says how tests, the compiler or the linter run. */
function isToolConfiguration(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const [tool = "", ...rest] = name.split(".");
  return NAMES.has(name)
    || STARTS.some((start) => name.startsWith(start))
    || (TOOLS.has(tool) && rest.some((part) => TOOL_FILES.includes(part)))
    || ((name.startsWith("tsconfig") || name.startsWith("jsconfig")) && name.endsWith(".json"));
}

/** Things that code found and that are no reason to reject a change, but after which only a person may merge it. */
export async function findFacts(
  changes: Pick<ChangeReader, "files" | "read" | "naming">, from: string, to: string, job: Job,
): Promise<string[]> {
  const facts: string[] = [];
  for (const { path, mode, oldMode } of await changes.files(from, to)) {
    if (isInstalled(path)) {
      continue;
    }
    if (isToolConfiguration(path)) {
      facts.push(`the test, compiler or lint configuration ${path} was changed`);
    }
    if (!isTestFile(path)) {
      continue;
    }
    if (path !== job.file) {
      facts.push(`the test file ${path} was changed, but the job is not about it`);
    }
    if (mode !== MISSING && oldMode !== MISSING) {
      const [before, after] = [await changes.read(from, path), await changes.read(to, path)].map((text) => countAssertions(text ?? "")) as [number, number];
      if (after < before) {
        facts.push(`the test file ${path} has fewer assertions than before: ${before} before, ${after} now`);
      }
    }
  }
  for (const { name } of updatesOf(job)) {
    if ((await changes.naming(from, name)).length > 0 && (await changes.naming(to, name)).length === 0) {
      facts.push(`the package ${name} was imported before the change and is not imported anywhere after it, but it is still updated`);
    }
  }
  const left = facts.length - MOST_FACTS;
  return [...facts.slice(0, MOST_FACTS).map((fact) => plainLine(fact, 500)), ...(left > 0 ? [`and ${left} more facts like these`] : [])];
}
