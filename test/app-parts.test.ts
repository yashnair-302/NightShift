import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createContext, runInContext } from "node:vm";
import { describe, expect, test } from "vitest";
import { createLooks } from "../src/app-looks.ts";
import { linesAfter, tellLine, tellTrouble } from "../src/app-pages.ts";
import { APP_SCRIPT } from "../src/app-script.ts";
import { changeAutoMerge, NotWritten, placesOf, withAutoMerge } from "../src/auto-merge.ts";
import { createGitHub } from "../src/github.ts";
import { rememberEach } from "../src/remembered.ts";
import type { LoggedEntry } from "../src/step-log.ts";
import { forgetWish, hasWish, saveWish } from "../src/stop-wish.ts";
import { fastClock } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";

describe("the one value in the settings file", () => {
  test("is found only as a field of the outermost object", () => {
    const text = '{"a": [{"autoMerge": 1}], "b": "\\"autoMerge\\": true", "auto\\u004derge" : true}';
    expect(placesOf(text, "autoMerge")).toEqual([text.lastIndexOf("true")]);
    expect(withAutoMerge(text, false)).toBe(text.replace(": true}", ": false}"));
    expect(withAutoMerge('{"autoMerge":true}', true)).toBe('{"autoMerge":true}');
    expect(["", "null", '"autoMerge"', '{"autoMerge": 1}', '{"autoMerge": true, "autoMerge": true}', "[true]"].map((one) => withAutoMerge(one, true))).toEqual(Array.from({ length: 6 }, () => undefined));
  });

  test("is not written if the file changed since the person saw it, or in the last moment, or cannot be read", async () => {
    const root = await temporaryDirectory();
    const file = path.join(root, "settings.json");
    const change = (seen: boolean, value: boolean, beforeWrite?: () => Promise<void>) => changeAutoMerge({ file, value, seen, stateFolder: path.join(root, "state"), now: new Date(0) }, beforeWrite);
    await expect(change(false, true)).rejects.toBeInstanceOf(NotWritten);
    await writeFile(file, '{"autoMerge": false}');
    await expect(change(true, true)).rejects.toThrow("was changed meanwhile");
    await expect(change(false, true, () => writeFile(file, '{"autoMerge": false, "x": 1}'))).rejects.toThrow("in this moment");
    expect(await readFile(file, "utf8")).toBe('{"autoMerge": false, "x": 1}');
    await writeFile(file, Buffer.from([0x7b, 0xff, 0x7d]));
    await expect(change(false, true)).rejects.toThrow("cannot be read");
  });
});

describe("the looks at GitHub", () => {
  function setUp(answers: (string | undefined | Error)[], remaining = 5_000) {
    const time = { now: 1_000_000 };
    let count = 0;
    const looks = createLooks({
      now: () => new Date(time.now), allowance: async () => ({ remaining, resetAt: new Date(time.now + 20 * 60_000) }),
      async look() {
        count += 1;
        const answer = answers.shift();
        if (answer instanceof Error) {
          throw answer;
        }
        return answer;
      },
    });
    const open = async (minutes = 0) => {
      time.now += minutes * 60_000;
      looks.pageIsOpen();
      await expect.poll(() => looks.isLooking()).toBe(false);
      return count;
    };
    return { looks, open, time };
  }

  test("come once a minute, at once when the user comes back, and never without a page", async () => {
    const { looks, open, time } = setUp([]);
    expect([await open(), await open(0.5), await open(0.6)]).toEqual([1, 1, 2]);
    looks.soon();
    expect(await open()).toBe(2);
    time.now += 6_000;
    expect(await open()).toBe(3);
  });

  test("wait longer after each error, whatever is pressed, and near the limit until it starts anew", async () => {
    const { looks, open } = setUp(["away", new Error("away"), undefined]);
    expect(await open()).toBe(1);
    looks.soon();
    expect([await open(1.5), await open(1), await open(3), await open(2)]).toEqual([1, 2, 2, 3]);
    expect(looks.problem()).toBeUndefined();
    const near = setUp([], 10);
    expect([await near.open(), await near.open(10)]).toEqual([0, 0]);
    expect(near.looks.problem()!.nextAt.getTime()).toBe(1_000_000 + 20 * 60_000);
  });

  test("are held while the notes are moved, and one is due right after that", async () => {
    const { looks, open } = setUp([]);
    const release = await looks.hold();
    expect(await open()).toBe(0);
    release();
    expect(await open()).toBe(1);
  });

  test("read GitHub's allowance and keep answers of the container for an hour", async () => {
    const github = createGitHub({ gh: async () => ({ exitCode: 0, stdout: '{"resources": {"core": {"remaining": 12, "reset": 100}}}', stderr: "", timedOut: false }), repo: "a/b", waitSeconds: 1 });
    expect(await github.allowance()).toEqual({ remaining: 12, resetAt: new Date(100_000) });
    const clock = fastClock(0);
    const remember = rememberEach(clock);
    let asked = 0;
    const get = () => remember("x", async () => (asked += 1));
    expect([await get(), await get()]).toEqual([1, 1]);
    await clock.sleep(61 * 60_000);
    expect(await get()).toBe(2);
    await expect(remember("y", async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await remember("y", async () => "yes")).toBe("yes");
  });
});

test("a wish to stop belongs to one shift", async () => {
  const root = await temporaryDirectory();
  expect(await hasWish(root, "a")).toBe(false);
  await saveWish(root, "a", new Date(0));
  expect([await hasWish(root, "a"), await hasWish(root, "b")]).toEqual([true, false]);
  await writeFile(path.join(root, "stop-wish.json"), "{");
  expect(await hasWish(root, "a")).toBe(false);
  await forgetWish(root);
});

describe("the log in simple words", () => {
  const line = (entry: Partial<LoggedEntry>): LoggedEntry => ({ time: "2026-12-23T18:00:00.000Z", jobId: "debt-1", step: "tests", attempt: 1, event: "started", ...entry });

  test.each<[Partial<LoggedEntry>, string | undefined]>([
    [{}, 'Started: testing the change for "Fix a".'],
    [{ event: "finished", detail: "rejected: The tests failed.\n\nsecret output" }, "Did not work: testing the change for \"Fix a\". Some of the project's own tests failed with this change, so it was not used."],
    [{ event: "asked" }, undefined],
    [{ step: "claim" }, undefined],
    [{ jobId: "shift", step: "shift", detail: "job debt-1" }, undefined],
    [{ event: "paused", detail: "connection refused" }, "A wait began. The internet or an online service could not be reached."],
    [{ event: "resumed" }, "The wait is over."], [{ event: "waiting" }, "There is nothing to do now, so NightShift waits for new work."],
    [{ event: "cap" }, "The spending limit is reached, so no new work starts."], [{ event: "restarted" }, "The shift was started again after it had stopped."],
    [{ event: "timeout" }, "The tests took too long and were stopped."], [{ event: "guard", detail: "a person stopped the shift" }, "A person stopped the shift."], [{ event: "guard", detail: "x" }, undefined],
    [{ event: "heartbeat", detail: "NightShift works." }, "NightShift works."],
  ])("%j", (entry, text) => {
    expect(tellLine(line(entry), () => "Fix a")).toBe(text);
  });

  test("grows from where the page was, and starts again for another log", () => {
    const entries = [line({}), line({ event: "asked" }), line({ event: "resumed" })];
    expect(linesAfter(entries, 1, () => undefined)).toEqual({ last: 3, lines: [expect.stringMatching(/^\d\d:\d\d:00 {2}The wait is over\.$/)] });
    expect(linesAfter(entries, 9, () => undefined).lines).toHaveLength(2);
  });

  test("a trouble is told in simple words, and its exact text is folded away and escaped", () => {
    const { text } = tellTrouble("The crew cannot start:\n- The GitHub CLI is not signed in. Run it.\n- <b>node_modules</b> is gone");
    expect(text).toContain("NightShift could not sign in to GitHub, so the sign-in needs you. Something in the settings or on this computer needs a person.");
    expect(text).toContain("&lt;b&gt;node_modules&lt;/b&gt;");
  });
});

/** As much of a browser's document as the script needs for its pieces. HTML is not read: a test says which buttons and details a text has. */
describe("the script of the pages", () => {
  class Fake {
    children: Fake[] = [];
    dataset: Record<string, string | undefined> = {};
    attributes: Record<string, string> = {};
    textContent = "";
    className = "";
    id = "";
    value = "";
    open = false;
    disabled = false;
    hidden = false;
    isHovered = false;
    isShown = false;
    top = 0;
    parent: Fake | undefined;
    readonly kind: string;
    constructor(kind: string) {
      this.kind = kind;
    }
    get isConnected() { return this.parent !== undefined; }
    get childElementCount() { return this.children.length; }
    get firstChild(): Fake | null { return this.children[0] ?? null; }
    get nextSibling(): Fake | null { return this.parent?.children[this.parent.children.indexOf(this) + 1] ?? null; }
    get innerHTML() { return this.textContent; }
    /** "button:Save details:More" makes a button and a details element. */
    set innerHTML(text: string) {
      this.textContent = text;
      this.children = text.split(" ").filter((word) => /^(?:button|details):/.test(word)).map((word) => {
        const [kind = "", name = ""] = word.split(":");
        const made = new Fake(kind);
        made.parent = this;
        made.dataset["do"] = name;
        if (kind === "details") {
          const summary = new Fake("summary");
          summary.textContent = name;
          made.children = [summary];
        }
        return made;
      });
    }
    all(): Fake[] { return this.children.flatMap((one) => [one, ...one.all()]); }
    contains(other: Fake | null): boolean { return other !== null && (other === this || this.all().includes(other)); }
    matches(kinds: string) { return kinds.split(", ").includes(this.kind); }
    querySelectorAll(what: string): Fake[] {
      return this.all().filter((one) => what.split(", ").some((part) => (part === "button:hover" ? one.isHovered : part.startsWith(".") ? one.className === part.slice(1) : one.kind === part)));
    }
    querySelector(what: string) { return this.querySelectorAll(what)[0] ?? null; }
    setAttribute(name: string, value: string) { this.attributes[name] = value; }
    getAttribute(name: string) { return this.attributes[name] ?? null; }
    getBoundingClientRect() { return { top: this.top, bottom: this.top + 100 }; }
    append(one: Fake) { one.parent = this; this.children.push(one); }
    remove() { this.parent!.children.splice(this.parent!.children.indexOf(this), 1); this.parent = undefined; }
    insertBefore(one: Fake, place: Fake | null) {
      if (one.parent !== undefined) { one.remove(); }
      one.parent = this;
      this.children.splice(place === null ? this.children.length : this.children.indexOf(place), 0, one);
    }
    closest(kind: string): Fake | null { return this.kind === kind ? this : this.parent?.closest(kind) ?? null; }
    focus() {}
    showModal() { this.isShown = true; }
    close() { this.isShown = false; }
  }

  interface Page {
    update: (blocks: { id: string; hash: string; text: string }[]) => void;
    agoText: (ms: number) => string;
    refresh: () => Promise<void>;
  }

  function openPage(answers: Record<string, () => { status: number; json: object } | undefined> = {}) {
    const [blocks, ...others] = ["blocks", "said", "closed", "question", "ask"].map((id) => Object.assign(new Fake("div"), { id })) as [Fake, ...Fake[]];
    const listeners = new Map<string, (event: object) => void>();
    const sent: { path: string; body: string | undefined }[] = [];
    const document = {
      body: { dataset: { view: "start" } }, hidden: false, activeElement: null as Fake | null, getElementById: (id: string) => [blocks, ...others].find((one) => one.id === id) ?? null,
      createElement: (kind: string) => new Fake(kind), addEventListener: (name: string, listen: (event: object) => void) => listeners.set(name, listen),
      querySelector: () => ({ content: "secret" }), querySelectorAll: (what: string) => (what === "button" ? blocks.querySelectorAll("button") : []),
    };
    const scope = createContext({
      document, setInterval: () => 0, scrollBy: () => {}, console, location: { assign: () => {} }, encodeURIComponent,
      fetch: async (path: string, { body, headers }: { body?: string; headers: Record<string, string> }) => {
        expect(headers["x-nightshift-secret"]).toBe("secret");
        sent.push({ path, body });
        const answer = Object.entries(answers).find(([start]) => path.startsWith(start))?.[1]();
        if (answer === undefined) {
          throw new Error("refused");
        }
        return { ok: answer.status === 200, status: answer.status, json: async () => answer.json };
      },
    });
    const page = runInContext(`(() => {${APP_SCRIPT.replaceAll("export const", "const")}\nreturn { update, agoText, refresh };})()`, scope) as Page;
    const click = async (button: Fake) => {
      listeners.get("click")!({ target: button });
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const show = (...given: [string, string][]) => page.update(given.map(([id, text]) => ({ id, hash: text, text })));
    return { ...page, document, blocks, show, click, sent, find: (id: string) => others.find((one) => one.id === id)!, texts: () => blocks.children.map((one) => one.textContent) };
  }

  test("is small and needs nothing from outside", () => {
    expect(APP_SCRIPT.length).toBeLessThan(12_000);
    expect(APP_SCRIPT).not.toMatch(/https?:|eval|import\s|new Function/);
  });

  test("changes only pieces that changed, keeps opened details, and puts new pieces at their place", () => {
    const { show, blocks, texts } = openPage();
    show(["a", "one"], ["b", "details:More x"]);
    const [a, b] = blocks.children as [Fake, Fake];
    b.children[0]!.open = true;
    show(["a", "one"], ["new", "new"], ["b", "details:More y"]);
    expect(texts()).toEqual(["one", "new", "details:More y"]);
    expect(blocks.children[0]).toBe(a);
    expect(blocks.children[2]).toBe(b);
    expect(b.children[0]!.open).toBe(true);
    show(["b", "details:More y"]);
    expect(texts()).toEqual(["details:More y"]);
  });

  test("a piece that is used right now waits and says so, and comes up to date afterwards", () => {
    const { show, blocks, document, texts } = openPage();
    show(["card", "button:Save"], ["gone", "button:Go"]);
    const [card, gone] = blocks.children as [Fake, Fake];
    document.activeElement = card.children[0]!;
    gone.children[0]!.isHovered = true;
    show(["card", "new"]);
    expect(texts()).toEqual(["button:Save", "button:Go"]);
    expect([card, gone].map((one) => one.children.at(-1)!.textContent)).toEqual(["This has just changed. Move away from it to see the newest state.", "This has just changed. Move away from it to see the newest state."]);
    expect(card.children[0]!.attributes["aria-disabled"]).toBe("true");
    document.activeElement = null;
    gone.children[0]!.isHovered = false;
    show(["card", "new"]);
    expect(texts()).toEqual(["new"]);
  });

  test("a press switches the button off at once, sends once, and asks before it goes on", async () => {
    const replies = [{ ask: "Start now?", values: { confirmed: "yes" } }, { said: "Done." }];
    const { show, blocks, click, sent, find } = openPage({ "/do/": () => ({ status: 200, json: replies.shift()! }), "/state": () => ({ status: 200, json: { blocks: [{ id: "now", hash: "x", text: "button:start" }] } }) });
    show(["now", "button:start"]);
    const button = blocks.children[0]!.children[0]!;
    button.dataset["values"] = "{}";
    const first = click(button);
    expect(button.disabled).toBe(true);
    await Promise.all([first, click(button)]);
    expect(sent.filter(({ path: address }) => address === "/do/start")).toHaveLength(1);
    expect([find("ask").isShown, find("question").textContent]).toEqual([true, "Start now?"]);
    await click(Object.assign(new Fake("button"), { id: "yes" }));
    expect(sent.filter(({ path: address }) => address === "/do/start").map(({ body }) => body)).toEqual(["{}", '{"confirmed":"yes"}']);
    expect(find("said").textContent).toBe("Done.");
  });

  test("a closed or restarted app switches everything off and says what to do", async () => {
    for (const status of [403, 0]) {
      const { show, blocks, refresh, find } = openPage(status === 0 ? {} : { "/state": () => ({ status, json: {} }) });
      show(["now", "button:start"]);
      await refresh();
      await refresh();
      expect(find("closed").textContent).toContain("double-click NightShift");
      expect(blocks.children[0]!.children[0]!.disabled).toBe(true);
    }
  });

  test("times go on in words", () => {
    const { agoText } = openPage();
    expect([1_000, 20_000, 60_000, 300_000, 3 * 3_600_000, -5].map(agoText)).toEqual(["1 second ago", "20 seconds ago", "1 minute ago", "5 minutes ago", "3 hours ago", "0 seconds ago"]);
  });
});

test("the file to double-click starts the app without a window and names no other program", async () => {
  const text = await readFile("NightShift.cmd", "utf8");
  expect(text).toContain('conhost.exe" --headless node.exe "%~dp0dist\\main.js" app');
  expect(text.replaceAll("\r\n", "")).not.toContain("\n");
});
