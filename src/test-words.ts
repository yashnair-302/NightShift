/*
 * Counts words in the text of a file, to see whether a change hides an issue or weakens a test. There is no parser,
 * so a word in a comment or a text counts too. Every repeat in a pattern is limited, so none can become slow.
 */

/** Comments that hide an issue from a tool, by the name to show. */
const HIDING: readonly (readonly [string, RegExp])[] = [
  ["NOSONAR", /nosonar/gi],
  ["@ts-ignore", /@ts-ignore/gi],
  ["@ts-nocheck", /@ts-nocheck/gi],
  ["@ts-expect-error", /@ts-expect-error/gi],
  ["eslint-disable", /eslint-disable/gi],
  ["istanbul ignore", /istanbul\s{1,9}ignore/gi],
  ["c8 ignore", /c8\s{1,9}ignore/gi],
  ["v8 ignore", /v8\s{1,9}ignore/gi],
  ["# noqa", /#\s{0,9}noqa/gi],
  ["# type: ignore", /#\s{0,9}type:\s{0,9}ignore/gi],
  ["# nosec", /#\s{0,9}nosec/gi],
  ["# pylint: disable", /#\s{0,9}pylint:\s{0,9}disable/gi],
  ["# pragma: no cover", /#\s{0,9}pragma:\s{0,9}no\s{0,9}cover/gi],
  ["@SuppressWarnings", /@Suppress(?:Warnings|FBWarnings)?\b/g],
  ["//nolint", /\/\/\s{0,9}nolint/gi],
  ["#nosec", /\/\/\s{0,9}#nosec/gi],
  ["#[allow(...)]", /#!?\[\s{0,9}(?:allow|expect)\s{0,9}\(/g],
  ["#pragma warning disable", /#pragma\s{1,9}warning\s{1,9}disable/gi],
  ["[SuppressMessage]", /\[\s{0,9}(?:assembly:\s{0,9})?SuppressMessage\b/g],
  ["rubocop:disable", /rubocop:\s{0,9}(?:disable|todo)/gi],
  ["@phpstan-ignore", /@phpstan-ignore/gi],
  ["@psalm-suppress", /@psalm-suppress/gi],
  ["phpcs:ignore", /phpcs:\s{0,9}(?:ignore|disable)/gi],
];

/** A name after a dot, such as `model.fit(` or `pattern.test(`, is not a test. */
const DISABLED: readonly RegExp[] = [
  /(?<![.\w$])(?:it|test|describe)(?:\.\w{1,30}){0,3}\.(?:skip|only|todo|failing)\b/g,
  /(?<![.\w$])(?:xit|xtest|xdescribe|fit|fdescribe)(?:\(|\.each\b)/g,
  /\bpytest\.mark\.(?:skipif|skip|xfail)\b/g,
  /\bunittest\.skip/g,
  // Java and Kotlin, Go, Rust, C#, PHP and Ruby
  /@(?:Disabled|Ignore)\b/g,
  /\b[tb]\.(?:Skip|Skipf|SkipNow)\(/g,
  /#\[\s{0,9}ignore\b/g,
  /\[\s{0,9}Ignore\b/g,
  /\bSkip\s{0,9}=\s{0,9}"/g,
  /\bmarkTest(?:Skipped|Incomplete)\b/g,
  /(?<![.\w$])(?:xit|xdescribe|xcontext|xspecify|skip|pending)\s{1,9}["']/g,
];
const TESTS: readonly RegExp[] = [
  /(?<![.\w$])(?:it|test)(?:\.\w{1,30}){0,3}[(`<]/g, /\bdef test_/g,
  /@(?:Test|ParameterizedTest|RepeatedTest)\b/g, /\bfunc (?:Test|Fuzz|Example)\w/g, /#\[\s{0,9}(?:\w{1,30}::)?test\b/g, /\[\s{0,9}(?:Fact|Theory|Test|TestCase|TestMethod)\b/g,
  /\bfunction test\w/g, /(?<![.\w$])(?:it|specify)\s{1,9}["']/g,
];
const ASSERTIONS: readonly RegExp[] = [/\bexpect\(/g, /assert/g, /\bt\.(?:Error|Errorf|Fatal|Fatalf)\(/g, /\bexpect\s{0,9}\{/g];

const countOf = (text: string, patterns: readonly RegExp[]): number =>
  patterns.reduce((sum, pattern) => sum + (text.match(pattern)?.length ?? 0), 0);

export const countDisabledTests = (text: string): number => countOf(text, DISABLED);
export const countTests = (text: string): number => countOf(text, TESTS);
export const countAssertions = (text: string): number => countOf(text, ASSERTIONS);

/** The first kind of hiding comment that is there more often than before. */
export function findNewHiding(before: string, after: string): string | undefined {
  return HIDING.find(([, pattern]) => countOf(after, [pattern]) > countOf(before, [pattern]))?.[0];
}

/** In small letters. Java, Kotlin and Scala tests may also be told by their folder. */
const TEST_ENDS = ["_test.go", "_test.rb", "_spec.rb", "_test.rs"];
/** How the names of tests end where a name starts each word with a capital letter, as in `CartTest.php`. */
const TEST_NAME = /(?:Test|Tests|TestCase|Spec|IT)\.(?:java|kt|kts|cs|php|scala|groovy)$/;

/** The usual names and folders of tests. */
export function isTestFile(path: string): boolean {
  const folders = path.toLowerCase().split("/");
  const name = folders.pop() ?? "";
  return folders.includes("__tests__")
    || /\.(?:spec|test)\./.test(name)
    || (name.endsWith(".py") && (name.startsWith("test_") || name.endsWith("_test.py")))
    || TEST_ENDS.some((end) => name.endsWith(end)) || (name.endsWith(".rb") && name.startsWith("test_")) || TEST_NAME.test(path)
    || (name.endsWith(".rs") && folders.includes("tests")) || (/\.(?:java|kt)$/.test(name) && folders.some((folder, index) => folder === "src" && folders[index + 1] === "test"));
}

export const isInstalled = (path: string): boolean => path.split("/").includes("node_modules");
