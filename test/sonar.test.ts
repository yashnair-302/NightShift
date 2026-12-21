import { expect, onTestFinished, test, vi } from "vitest";
import { SetupError } from "../src/setup-error.ts";
import { createSonarClient, readSonarToken } from "../src/sonar.ts";
import { fastClock, issue, issuePage, PROJECT, stubSonar } from "./fake-sonar.ts";

function client(token?: string) {
  const clock = fastClock();
  return { clock, sonar: createSonarClient({ projectKey: PROJECT, token, clock }) };
}

const messageOf = (promise: Promise<unknown>) => promise.then(() => "no error", (error: Error) => error.message);

test("all pages of issues are read, with GET only and the token only in a header", async () => {
  const all = Array.from({ length: 1_100 }, (_, index) => issue(`i${index}`, `src/${index}.ts`));
  const requests = stubSonar(({ query }) => {
    const start = (Number(query["p"]) - 1) * Number(query["ps"]);
    return issuePage(all.slice(start, start + Number(query["ps"])), all.length);
  });
  const issues = await client("secret-token").sonar.openIssues();

  expect(issues).toHaveLength(1_100);
  expect(issues[0]).toEqual({
    key: "i0", rule: "typescript:S7773", type: "CODE_SMELL", message: "Prefer that.", file: "src/0.ts", line: 1,
  });
  expect(requests.map(({ query }) => query["p"])).toEqual(["1", "2", "3"]);
  for (const request of requests) {
    expect(request).toMatchObject({
      path: "api/issues/search", method: "GET", authorization: "Bearer secret-token",
      query: { componentKeys: PROJECT, resolved: "false" },
    });
    expect(request.url).not.toContain("secret");
  }
});

test("an incomplete list of issues is never used", async () => {
  stubSonar(() => issuePage([issue("a", "a.ts")], 2));
  await expect(client().sonar.openIssues()).rejects.toThrow("changed while it was read");
  stubSonar(() => issuePage([], 10_001));
  await expect(client().sonar.openIssues()).rejects.toThrow("lists no more than 10000");
});

test("429, 5xx and network errors are tried again after a wait", async () => {
  const answers = [
    () => new Response("", { status: 429, headers: { "retry-after": "7" } }),
    () => new Response("", { status: 503 }),
    () => { throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }); },
    () => ({ pullRequests: [] }),
  ];
  const requests = stubSonar(() => answers[requests.length - 1]!());
  const { sonar, clock } = client();
  expect(await sonar.pullRequests()).toEqual([]);
  expect(clock.slept).toEqual([7_000, 4_000, 8_000]);
  expect(requests[0]!.authorization).toBeNull();
});

test("trying again has a limit, and the message repeats no header", async () => {
  const requests = stubSonar(() => { throw new TypeError("bad header Bearer secret-token", { cause: { code: "ECONNREFUSED" } }); });
  const message = await messageOf(client("secret-token").sonar.pullRequests());
  expect(message).toContain("after 5 tries: network error ECONNREFUSED");
  expect(message).not.toContain("secret");
  expect(requests).toHaveLength(5);
});

test.each([
  [401, "Check SONAR_TOKEN"], [403, "no access"], [404, "sonarProjectKey"],
])("status %d is a setup problem and is not tried again", async (status, text) => {
  const requests = stubSonar(() => new Response("{}", { status }));
  const error = await client("secret-token").sonar.latestAnalysis().catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(SetupError);
  expect((error as Error).message).toContain(text);
  expect((error as Error).message).not.toContain("secret");
  expect(requests).toHaveLength(1);
});

test("a redirect is refused", async () => {
  stubSonar(() => new Response(null, { status: 302, headers: { location: "https://example.com" } }));
  await expect(client("secret-token").sonar.pullRequests()).rejects.toThrow("status 302");
});

test("answers with an unexpected shape are refused", async () => {
  const { sonar } = client();
  const attempt = async (answer: unknown, read: () => Promise<unknown>) => {
    stubSonar(() => answer);
    return messageOf(read());
  };
  expect(await attempt(new Response("<html>"), sonar.pullRequests)).toContain("is not JSON");
  expect(await attempt([], sonar.pullRequests)).toContain("is not an object");
  expect(await attempt({}, sonar.pullRequests)).toContain("pullRequests is not a list");
  expect(await attempt({ pullRequests: [{ key: 7 }] }, sonar.pullRequests)).toContain("key is not a text");
  expect(await attempt({ issues: [] }, sonar.openIssues)).toContain("paging is not an object");
  expect(await attempt(issuePage([issue("a", "a.ts", { line: "1" })]), sonar.openIssues)).toContain("is not a whole number");
  expect(await attempt({ projectStatus: { status: "GREEN", conditions: [] } }, () => sonar.gate(1))).toContain("gate status");
});

test("the latest analysis and project-wide issues are read", async () => {
  stubSonar(({ path }) => path === "api/issues/search"
    ? issuePage([issue("a", "", { component: PROJECT, line: undefined })])
    : { analyses: [{ key: "k", revision: "abc" }] });
  expect(await client().sonar.latestAnalysis()).toEqual({ key: "k", commit: "abc" });
  expect(await client().sonar.openIssues()).toMatchObject([{ file: null, line: null }]);
  stubSonar(() => ({ analyses: [] }));
  expect(await client().sonar.latestAnalysis()).toBeUndefined();
});

test("the token is optional, and a broken one is refused without showing it", async () => {
  onTestFinished(() => void vi.unstubAllEnvs());
  vi.stubEnv("SONAR_TOKEN", undefined);
  expect(readSonarToken()).toBeUndefined();
  vi.stubEnv("SONAR_TOKEN", " good ");
  expect(readSonarToken()).toBe("good");
  vi.stubEnv("SONAR_TOKEN", "two\nlines");
  expect(await messageOf((async () => readSonarToken())())).toMatch(/^SONAR_TOKEN holds characters/);
});
