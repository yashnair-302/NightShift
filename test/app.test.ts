import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { claimApp, isAppAddress } from "../src/app.ts";
import { readResults, saveProblem, saveSolved } from "../src/app-result.ts";
import { createChoices } from "../src/choices.ts";
import { saveGuard } from "../src/guard-record.ts";
import { readShift } from "../src/shift-record.ts";
import { lockState } from "../src/state-lock.ts";
import { readLog } from "../src/step-log.ts";
import { hasWish } from "../src/stop-wish.ts";
import { ask, setUpApp, SETTINGS_TEXT, type AppPlan } from "./app-setup.ts";
import { at, job, openReport, ready } from "./night.ts";
import { conflict, DEBT, failed, jestExtended, refused, updateJob } from "./solution-setup.ts";

const JEST = failed(updateJob(jestExtended), conflict());
const HOSTILE = '<img src=x onerror="alert(1)"><script>alert(2)</script>';

/** An app after its first look at GitHub, so that the cards are there. */
async function setUpCards(plan: AppPlan = {}) {
  const app = await setUpApp({ states: [JEST, refused(DEBT)], ...plan });
  await app.blocks();
  await expect.poll(async () => [...(await app.blocks()).keys()].filter((id) => id.startsWith("card-")).length, { timeout: 10_000 }).toBeGreaterThan(0);
  const cards = [...(await app.blocks())].filter(([id]) => id.startsWith("card-"));
  const idOf = (words: string): string => cards.find(([, text]) => text.includes(words))![0].slice("card-".length);
  return { ...app, idOf };
}

/** An app that finds a running shift, whose process is a stand-in and whose lock is real. */
async function setUpRunning(plan: AppPlan = {}) {
  const app = await setUpApp({ isFinished: false, running: job("debt-9", { file: "src/a.ts", rule: "typescript:S1" }), lines: [[0, { detail: "job debt-9" }], [1, { jobId: "debt-9", step: "fix", event: "started" }]], ...plan });
  const record = (await readShift(app.stateFolder))!;
  app.time.now = at(2).getTime();
  await saveGuard(app.stateFolder, {
    version: 1, node: process.execPath, script: process.execPath, settingsFile: app.settingsFile, root: app.root, end: record.end, shift: record.start, folder: record.folder, process: app.guard.own,
    runSince: record.start, restarts: 0, hasTask: true, hadToken: false, report: { ...app.place.settings, gitExecutable: "git" },
  });
  const lock = await lockState(app.stateFolder);
  let isHeld = true;
  const release = async () => {
    if (isHeld) {
      isHeld = false;
      await lock.release();
    }
  };
  onTestFinished(release);
  return { ...app, record, release };
}

describe("the server", () => {
  test("gives out its own page, script and style, with a strict policy and nothing inline", async () => {
    const { get, secret } = await setUpApp();
    const page = await get("/");
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toBe("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    expect(page.headers).toMatchObject({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
    expect(page.body.match(/<script/g)).toHaveLength(1);
    expect(page.body).not.toMatch(/<style| on\w+=|style=/);
    expect(page.body).not.toMatch(/node dist|approve command/);
    expect(secret).toHaveLength(64);
    expect([(await get("/app.js")).headers["content-type"], (await get("/app.css")).headers["content-type"]]).toEqual(["text/javascript; charset=utf-8", "text/css; charset=utf-8"]);
  });

  test("refuses other hosts, origins and secrets, and a button pressed with GET", async () => {
    const { get, press, port, own, settingsFile } = await setUpApp();
    const off = { value: "off" };
    expect((await get("/", { host: `evil.example:${port}` })).status).toBe(403);
    expect((await get("/", { host: `localhost:${port}` })).status).toBe(403);
    expect((await get("/", { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await get("/state?view=start")).status).toBe(403);
    expect((await get("/log?after=0", { "x-nightshift-secret": "0".repeat(64) })).status).toBe(403);
    expect((await press("auto-merge", off, { headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect((await press("auto-merge", off, { headers: { origin: undefined } })).status).toBe(403);
    expect((await press("auto-merge", off, { headers: { "x-nightshift-secret": undefined } })).status).toBe(403);
    expect((await press("auto-merge", off, { headers: { "x-nightshift-secret": "wrong" } })).status).toBe(403);
    expect((await press("auto-merge", off, { headers: { "content-type": "text/plain" } })).status).toBe(415);
    expect((await get("/do/auto-merge", own)).status).toBe(404);
    expect((await ask(port, "/", { method: "PUT" })).status).toBe(405);
    expect(await readFile(settingsFile, "utf8")).toBe(SETTINGS_TEXT);
  });

  test("refuses unknown actions, ids, values and pages, a path with dots, a body that is too long, and an end time in the past", async () => {
    const { get, press, own, guard, time } = await setUpApp();
    expect((await press("delete-all")).status).toBe(400);
    expect((await press("constructor")).status).toBe(400);
    expect((await press("answer", { id: "0".repeat(24), choice: "now" })).reply.said).toContain("not on the current list");
    expect((await press("answer", { id: "../../x", choice: "now" })).status).toBe(400);
    expect((await press("answer", { id: "0".repeat(24), choice: "merge" })).status).toBe(400);
    expect((await press("start-shift", { value: "06:00", command: "calc.exe" })).status).toBe(400);
    expect((await press("start-shift", { value: { x: 1 } })).status).toBe(400);
    expect((await press("start-shift", { value: "x".repeat(5_000) })).status).toBe(413);
    expect((await press("start-shift", {}, { body: "{" })).status).toBe(400);
    expect((await press("start-shift", { value: new Date(time.now - 60_000).toISOString() })).status).toBe(400);
    expect((await press("start-shift", { value: "soon" })).status).toBe(400);
    expect((await press("start-shift", { value: new Date(time.now + 9 * 86_400_000).toISOString() })).status).toBe(400);
    for (const address of ["/shift/..", "/shift/../state/guard.json", "/shift/%2e%2e", "/settings.json", "/shift/2020-01-01T00-00", "//evil", "/state/x"]) {
      expect((await get(address, own)).status, address).toBe(404);
    }
    expect((await get("/log?after=-1", own)).status).toBe(400);
    expect(guard.started).toEqual([]);
  });

  test("text from outside stays harmless in the page and in a live update", async () => {
    const states = [ready(job("debt-1", { file: HOSTILE, rule: "typescript:S1", title: HOSTILE }), 1)];
    const { get, blocks, folder } = await setUpApp({ states, recheck: states.map((state) => openReport(state)) });
    for (const text of [(await get("/")).body, (await get(`/shift/${folder}`)).body, [...(await blocks()).values()].join(""), [...(await blocks(folder)).values()].join("")]) {
      expect(text).not.toContain("<img");
      expect(text).not.toContain("alert(2)</script>");
    }
  });
});

describe("the start page", () => {
  test("shows that nothing runs, the newest report and the pull requests that need the user", async () => {
    const states = [ready(job("debt-1", { file: "src/a.ts", rule: "typescript:S1" }), 1)];
    const { blocks, folder } = await setUpApp({ states, recheck: states.map((state) => openReport(state)), world: { pulls: { 1: {} } } });
    const page = await blocks();
    expect(page.get("now")).toContain("Nothing. No shift is running.");
    expect(page.get("newest")).toContain(`href="/shift/${folder}"`);
    expect(page.get("pull-1")).toContain('href="https://github.com/owner/target/pull/1"');
    expect(page.get("merging")).toContain("Off: every change waits for you.");
    expect([...page.values()].join("")).not.toMatch(/>(?:Merge|Close pull request)</);
  });

  test("a merge on GitHub shows on the start page and in the report without a reload, and GitHub is asked once a minute for all pages", async () => {
    const states = [ready(job("debt-1", { file: "src/a.ts", rule: "typescript:S1" }), 1)];
    const { blocks, folder, world, time, looks } = await setUpApp({ states, recheck: states.map((state) => openReport(state)), world: { pulls: { 1: {} } } });
    await blocks();
    await expect.poll(async () => (await blocks()).get("checked")).toContain("Checked");
    await Promise.all([blocks(), blocks(folder), blocks()]);
    expect(looks).toHaveLength(1);
    world.pulls[1] = { isOpen: false, isMerged: true, mergeCommit: "a".repeat(40) };
    time.now += 61_000;
    await expect.poll(async () => (await blocks()).has("pull-1")).toBe(false);
    expect((await blocks(folder)).get("open")).toContain("Already merged, nothing to do.");
    expect(looks).toHaveLength(2);
  });

  test("says since when it is not up to date, and asks less often while GitHub is away", async () => {
    const { blocks, world, time, looks } = await setUpCards();
    world.isGitHubAway = true;
    world.base = undefined;
    time.now += 61_000;
    await expect.poll(async () => (await blocks()).get("checked")).toContain("Not up to date, because GitHub cannot be reached. Last checked at");
    const { length } = looks;
    time.now += 61_000;
    await blocks();
    expect(looks).toHaveLength(length);
    time.now += 61_000;
    await blocks();
    expect(looks).toHaveLength(length + 1);
  });

  test("settings that cannot be used switch the buttons off and say why, in simple words and with the exact reason folded away", async () => {
    const { blocks, press, guard } = await setUpApp({ options: () => ({ loadPlace: async () => Promise.reject(new Error('Settings file x needs fixing:\n- "model" is missing')) }) });
    const page = await blocks();
    expect(page.get("settings")).toMatch(/NightShift cannot work yet\..*<details>.*&quot;model&quot; is missing/s);
    expect(page.get("now")).toContain(" disabled>Start night shift");
    expect((await press("start-shift", { value: "06:00", confirmed: "yes" })).reply.said).toContain("settings need a person");
    expect(guard.started).toEqual([]);
  });
});

describe("starting and stopping", () => {
  test("a shift starts once after the full date and time was confirmed, and a double click starts no second one", async () => {
    const { press, guard, blocks, settingsFile, root } = await setUpApp();
    const { reply } = await press("start-shift", { value: "06:00" });
    expect(reply.ask).toMatch(/^Start the night shift now\? It works until \d{1,2} December 2026 at 6:00 AM\.$/);
    expect(guard.started).toEqual([]);
    const answers = await Promise.all([press("start-shift", reply.values), press("start-shift", reply.values)]);
    expect(answers.map((one) => one.reply.said).filter((said) => said!.startsWith("The shift is starting."))).toHaveLength(1);
    expect(guard.started).toEqual([{ node: "node.exe", args: ["main.js", "app-shift", settingsFile, reply.values!["value"]], folder: root }]);
    expect((await blocks()).get("now")).toContain("A shift is starting.");
    expect((await press("start-shift", reply.values)).reply.said).toBe("A shift is starting.");
    expect(guard.started).toHaveLength(1);
  });

  test("a shift that did not begin says why, and one that gives no sign at all does too", async () => {
    const { press, blocks, stateFolder, time } = await setUpApp();
    const start = async () => press("start-shift", (await press("start-shift", { value: "06:00" })).reply.values);
    await start();
    await saveProblem(stateFolder, { at: new Date(time.now + 1_000).toISOString(), text: "The crew cannot start:\n- Docker does not answer. Start Docker Desktop, then start the crew again." });
    await expect.poll(async () => (await blocks()).get("now")).toContain("did not begin.");
    expect((await blocks()).get("now")).toContain("The separate place where the tests run was not available.");
    await start();
    time.now += 91_000;
    await expect.poll(async () => (await blocks()).get("now")).toContain("gave no sign of life");
  });

  test("a running shift shows its job, its number, the cost and its last sign of life, and nothing else can start", async () => {
    const { blocks, press, guard, log, time, own, get } = await setUpRunning();
    const now = (await blocks()).get("now")!;
    expect(now).toContain("Working on job 1: Fixes what SonarQube found in src/a.ts.");
    expect(now).toContain("Last sign of life <time");
    expect(now).toMatch(/0 jobs done, 0 waiting\. The AI has cost/);
    expect((await press("start-shift", { value: "06:00" })).reply.said).toBe("A shift is running already.");
    expect(guard.started).toEqual([]);
    const lines = JSON.parse((await get("/log?after=0", own)).body) as { last: number; lines: string[] };
    expect(lines.lines.at(-1)).toMatch(/^\d\d:\d\d:\d\d {2}Started: making the change for "/);
    await log.write({ jobId: "shift", step: "shift", attempt: 1, event: "heartbeat", detail: "NightShift has been working." });
    time.now += 2_000;
    expect(JSON.parse((await get(`/log?after=${lines.last}`, own)).body)).toMatchObject({ last: lines.last + 1, lines: [expect.stringContaining("NightShift has been working.")] });
    time.now += 10 * 60_000;
    expect((await blocks()).get("now")).toContain("no sign of life for more than 5 minutes");
  });

  test("stop after this job saves the wish, and stop now asks first and ends it as stopped by a person", async () => {
    const { press, blocks, record, stateFolder, guard, release, shiftFolder } = await setUpRunning();
    expect((await press("stop-after-job")).reply.said).toContain("The shift ends after this job.");
    expect(await hasWish(stateFolder, record.start)).toBe(true);
    expect((await blocks()).get("now")).toContain("It ends after this job, because you wanted that.");
    const { reply } = await press("stop-now");
    expect(reply.ask).toContain("Stop the shift now?");
    expect(guard.stopped).toEqual([]);
    await release();
    expect((await press("stop-now", reply.values)).reply.said).toContain("The shift was stopped.");
    expect(guard.stopped).toEqual([process.pid]);
    expect((await readLog(shiftFolder)).some(({ event, data }) => event === "guard" && data?.["is"] === "stopped")).toBe(true);
    expect((await press("stop-after-job")).reply.said).toContain("nothing to stop");
  });

  test("closing the app leaves the shift alone, and an open page then gets no answer", async () => {
    const { press, app, guard, port } = await setUpRunning();
    expect((await press("close-app")).reply.said).toContain("The shift goes on by itself.");
    await app.closed;
    expect(guard.stopped).toEqual([]);
    await expect(ask(port, "/")).rejects.toThrow();
  });

  test("a page of an earlier start is refused, and a second app gets the address of the first one", async () => {
    const [first, second] = [await setUpApp(), await setUpApp()];
    expect((await second.get("/state?view=start", first.own)).status).toBe(403);
    const claimed = await claimApp(first.stateFolder, () => first.app.server.address);
    expect(await claimApp(first.stateFolder, () => "other")).toEqual({ address: first.app.server.address });
    await ("release" in claimed ? claimed.release() : undefined);
    expect([isAppAddress(first.app.server.address), isAppAddress("http://127.0.0.1:80/x"), isAppAddress("calc.exe")]).toEqual([true, false, false]);
  });
});

describe("the answers", () => {
  test("next shift, later and no are saved for exactly that card", async () => {
    const { press, idOf, stateFolder, blocks } = await setUpCards();
    const id = idOf("jest-extended");
    const saved = async () => (await createChoices(stateFolder).read()).choices.map(({ key, choice }) => [key, choice]);
    expect((await press("answer", { id, choice: "next" })).reply.said).toContain("next shift");
    expect(await saved()).toEqual([[id, "next"]]);
    expect((await blocks()).get(`card-${id}`)).toContain("You said yes.");
    await press("answer", { id, choice: "later" });
    expect(await saved()).toEqual([]);
    await press("answer", { id, choice: "no" });
    expect(await saved()).toEqual([[id, "no"]]);
    expect((await blocks()).has(`card-${id}`)).toBe(false);
  });

  test("solve now asks once, starts once and shows the progress and the result on the same card", async () => {
    const { press, idOf, guard, blocks, stateFolder, settingsFile, time, folder } = await setUpCards();
    const id = idOf("jest-extended");
    const { reply } = await press("answer", { id, choice: "now" });
    expect(reply).toEqual({ ask: "Start now?", values: { id, choice: "now", confirmed: "yes" } });
    expect((await press("answer", reply.values)).reply.said).toContain("NightShift starts with it now.");
    expect((await press("answer", reply.values)).reply.said).toBe("A shift is starting.");
    expect(guard.started.map(({ args }) => args)).toEqual([["main.js", "app-solve", settingsFile, id]]);
    expect((await createChoices(stateFolder).read()).choices).toMatchObject([{ key: id, choice: "next" }]);
    expect((await blocks()).get(`card-${id}`)).toContain("NightShift is starting with this.");
    expect((await blocks()).get(`card-${id}`)).not.toContain("Solve now");
    await saveSolved(stateFolder, id, { title: "Update jest-extended", text: "Solved once you merge pull request 7: https://github.com/owner/target/pull/7", at: new Date(time.now + 1).toISOString() });
    const card = (await blocks()).get(`card-${id}`)!;
    expect(card).toContain("<strong>Solved once you merge pull request 7.</strong>");
    expect(card).toContain('href="https://github.com/owner/target/pull/7"');
    expect((await blocks(folder)).get("not-solved")).toContain("Solved once you merge");
  });

  test("a problem that was solved right before the press is not solved again", async () => {
    const { press, idOf, world, guard, blocks, time } = await setUpCards();
    const id = idOf("jest-extended");
    world.versions["jest-extended"] = "7.0.0";
    world.base = "base-2";
    expect((await press("answer", { id, choice: "now", confirmed: "yes" })).reply.said).toBe("Already solved, nothing to do.");
    expect(guard.started).toEqual([]);
    time.now += 61_000;
    await expect.poll(async () => (await blocks()).has(`card-${id}`)).toBe(false);
    // It comes back on every page once the problem does.
    world.versions["jest-extended"] = "4.0.2";
    world.base = "base-3";
    time.now += 61_000;
    await expect.poll(async () => (await blocks()).has(`card-${id}`)).toBe(true);
  });

  test("another person's pull request for the same package is named before anything starts", async () => {
    const { press, idOf, guard } = await setUpCards({ world: { pulls: { 7: { headRepo: "someone/target", headBranch: "mine" } }, files: { 7: [{ path: "package.json", patch: '+    "jest-extended": "^7.0.0"' }] } } });
    const id = idOf("jest-extended");
    expect((await press("answer", { id, choice: "now" })).reply.ask).toBe("1 pull request by someone else (7) already changes the same package. Start now?");
    expect((await press("answer", { id, choice: "next" })).reply.ask).toContain("Go on anyway?");
    expect(guard.started).toEqual([]);
  });

  test("while a shift runs, solve now is off with a reason, and a press from an old page is saved for the next one", async () => {
    const { press, idOf, guard, stateFolder, time, blocks } = await setUpCards({ isFinished: false });
    const id = idOf("jest-extended");
    const record = (await readShift(stateFolder))!;
    time.now = Math.max(time.now, Date.parse(record.start));
    const lock = await lockState(stateFolder);
    onTestFinished(() => lock.release());
    expect((await blocks()).get(`card-${id}`)).toMatch(/ disabled>Solve now<.*A shift is running, so nothing can start now/s);
    expect((await press("answer", { id, choice: "now", confirmed: "yes" })).reply.said).toBe("A shift is running. This is saved for the next one.");
    expect(guard.started).toEqual([]);
    expect((await createChoices(stateFolder).read()).choices).toMatchObject([{ key: id, choice: "next" }]);
  });

  test("a window that cannot be opened is told, and the yes is kept", async () => {
    const { press, idOf, stateFolder, blocks } = await setUpCards({ options: () => ({ processes: { start: async () => Promise.reject(new Error("The window could not be opened: no")) } }) });
    const id = idOf("jest-extended");
    expect((await press("answer", { id, choice: "now", confirmed: "yes" })).status).toBe(500);
    expect((await readResults(stateFolder)).solved[id]?.text).toContain("It could not be started.");
    expect((await createChoices(stateFolder).read()).choices).toHaveLength(1);
    expect((await blocks()).get(`card-${id}`)).toContain("It could not be started.");
  });
});

describe("the merge switch", () => {
  const changed = SETTINGS_TEXT.replace(':\tfalse', ":\ttrue");

  test("asks before it is switched on, not before it is switched off, and changes no other byte", async () => {
    const { press, settingsFile, stateFolder, blocks } = await setUpApp();
    const { reply } = await press("auto-merge", { value: "on" });
    expect(reply.ask).toBe("NightShift will then change the main code of owner/target without asking you each time. Switch it on?");
    expect(await readFile(settingsFile, "utf8")).toBe(SETTINGS_TEXT);
    await press("auto-merge", reply.values);
    expect(await readFile(settingsFile, "utf8")).toBe(changed);
    expect((await blocks()).get("merging")).toMatch(/itself: on<.*Switch it off</s);
    expect((await press("auto-merge", { value: "off" })).reply.said).toBe("Off: every change waits for you.");
    expect(await readFile(settingsFile, "utf8")).toBe(SETTINGS_TEXT);
    expect((await readFile(path.join(stateFolder, "auto-merge.jsonl"), "utf8")).trim().split("\n").map((line) => (JSON.parse(line) as { autoMerge: boolean }).autoMerge)).toEqual([true, false]);
  });

  test("works during a shift, writes to its log, and tells of a merge that is just happening", async () => {
    const { press, shiftFolder, log } = await setUpRunning({ settingsText: changed });
    await log.write({ jobId: "debt-9", step: "merge", attempt: 1, event: "started" });
    expect((await press("auto-merge", { value: "off" })).reply.said).toContain("One merge is happening at this very moment");
    expect((await readLog(shiftFolder)).at(-1)).toMatchObject({ event: "setting", data: { autoMerge: false } });
  });

  test.each([["{", "cannot be used"], ["[]", "cannot be used"], ['{"autoMerge": "yes"}', "cannot be used"], ['{"autoMerge": false, "autoMerge": false}', "unusual way"]])("a damaged file %s is left as it is", async (text, said) => {
    const { press, settingsFile, blocks } = await setUpApp({ settingsText: text });
    expect((await press("auto-merge", { value: "on", confirmed: "yes" })).reply.said).toContain(said);
    expect(await readFile(settingsFile, "utf8")).toBe(text);
    await writeFile(settingsFile, '{"autoMerge": true}');
    expect((await blocks()).get("merging")).toContain("itself: on");
  });
});
