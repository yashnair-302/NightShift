/* What no page may show, for every page that a test builds. */
import { expect } from "vitest";

/** What a reader sees: the page without its style sheet and its marks. */
export const visibleText = (page: string): string => (page.split("</style>")[1] ?? page)
  .split("<").map((part, index) => (index === 0 ? part : part.slice(part.indexOf(">") + 1))).join(" ")
  .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&#96;", "`").replaceAll("&amp;", "&")
  .split(/\s/).filter((word) => word !== "").join(" ");

const FORBIDDEN = ["exit code", "exited with", "npm error", "ERESOLVE", "stack", "`", "node_modules", "--", "Skeptic", "quality gate", "commit", "babysitter"];

/** Checks that a page, or another text for the same reader, holds only simple words. */
export function expectSimple(page: string, technical: readonly string[] = []): void {
  const text = visibleText(page);
  for (const words of [...FORBIDDEN, ...technical]) {
    expect(text.toLowerCase()).not.toContain(words.toLowerCase());
  }
  expect(text).not.toMatch(/\b(?:debt|deps)-[a-z0-9]/i);
  expect(text).not.toMatch(/\b[0-9a-f]{40}\b/);
}
