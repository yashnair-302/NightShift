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
];

/** A name after a dot, such as `model.fit(` or `pattern.test(`, is not a test. */
const DISABLED: readonly RegExp[] = [
  /(?<![.\w$])(?:it|test|describe)(?:\.\w{1,30}){0,3}\.(?:skip|only|todo|failing)\b/g,
  /(?<![.\w$])(?:xit|xtest|xdescribe|fit|fdescribe)(?:\(|\.each\b)/g,
  /\bpytest\.mark\.(?:skipif|skip|xfail)\b/g,
  /\bunittest\.skip/g,
];
const TESTS: readonly RegExp[] = [/(?<![.\w$])(?:it|test)(?:\.\w{1,30}){0,3}[(`<]/g, /\bdef test_/g];
const ASSERTIONS: readonly RegExp[] = [/\bexpect\(/g, /assert/g];

const countOf = (text: string, patterns: readonly RegExp[]): number =>
  patterns.reduce((sum, pattern) => sum + (text.match(pattern)?.length ?? 0), 0);

export const countDisabledTests = (text: string): number => countOf(text, DISABLED);
export const countTests = (text: string): number => countOf(text, TESTS);
export const countAssertions = (text: string): number => countOf(text, ASSERTIONS);

/** The first kind of hiding comment that is there more often than before. */
export function findNewHiding(before: string, after: string): string | undefined {
  return HIDING.find(([, pattern]) => countOf(after, [pattern]) > countOf(before, [pattern]))?.[0];
}

/** The usual names and folders of JavaScript, TypeScript and Python tests. */
export function isTestFile(path: string): boolean {
  const folders = path.toLowerCase().split("/");
  const name = folders.pop() ?? "";
  return folders.includes("__tests__")
    || /\.(?:spec|test)\./.test(name)
    || (name.endsWith(".py") && (name.startsWith("test_") || name.endsWith("_test.py")));
}

export const isInstalled = (path: string): boolean => path.split("/").includes("node_modules");
