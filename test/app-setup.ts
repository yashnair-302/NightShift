/* The whole app with a real server on this computer, and stand-ins for GitHub, SonarQube, the browser and the started shift. No program is started and no git is needed. */
import { mkdir, writeFile } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { onTestFinished } from "vitest";
import { startApp, type AppOptions } from "../src/app.ts";
import type { AppPlace } from "../src/app-state.ts";
import { createApprovals } from "../src/approvals.ts";
import { createFileCheckpointStore } from "../src/checkpoint-store.ts";
import { createChoices } from "../src/choices.ts";
import type { JobState } from "../src/job.ts";
import { findSeenPulls, writeDashboard } from "../src/night-report.ts";
import type { Settings } from "../src/settings.ts";
import { createLook } from "../src/still-there.ts";
import { createFileStepLog } from "../src/step-log.ts";
import { fakeGuard } from "./fake-guard.ts";
import { setUp, type Night } from "./night.ts";
import { createWorld, lookOptions, NOW, type World } from "./solution-setup.ts";

export interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface Asked {
  method?: string;
  headers?: Record<string, string | undefined>;
  body?: string;
}

/** A request as it is, also with a Host or a path that `fetch` would not send. */
export function ask(port: number, address: string, { method = "GET", headers = {}, body }: Asked = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const given = Object.fromEntries(Object.entries({ host: `127.0.0.1:${port}`, ...headers }).filter((one): one is [string, string] => one[1] !== undefined));
    const sent = request({ host: "127.0.0.1", port, path: address, method, headers: given, agent: false }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (chunk: string) => {
        text += chunk;
      }).on("end", () => resolve({ status: response.statusCode!, headers: response.headers, body: text }));
    });
    sent.on("error", reject);
    sent.end(body);
  });
}

export const SETTINGS_TEXT = '{\r\n  "note": "autoMerge\\": true",\n  "autoMerge" :\tfalse,\r\n  "inner": { "autoMerge": true }, "name": "J\u00f6rg \u0928"\n\n}';

export interface AppPlan extends Night {
  world?: Partial<World>;
  settings?: Partial<Settings>;
  settingsText?: string;
  options?: (tools: { root: string; stateFolder: string; settingsFile: string; world: World; time: { now: number } }) => Partial<AppOptions>;
}

/** `time.now` is the app's clock, which a test moves on. */
export async function setUpApp({ world: changes, settings = {}, settingsText = SETTINGS_TEXT, options, ...night }: AppPlan = {}) {
  const { place: written, folder, log } = await setUp(night);
  const { stateFolder, runsFolder, git } = written;
  const root = path.dirname(stateFolder);
  const settingsFile = path.join(root, "settings.json");
  await writeFile(settingsFile, settingsText);
  const world = createWorld(changes);
  const time = { now: NOW.getTime() };
  const now = () => new Date(time.now);
  const place: AppPlace = { ...written, git, now, settings: { ...written.settings, testTimeLimitSeconds: 600, ...settings } as Settings };
  const guard = fakeGuard();
  const approvals = () => createApprovals({
    checkpoints: createFileCheckpointStore(stateFolder), choices: createChoices(stateFolder), stateFolder, githubRepo: "owner/target", testTimeLimitSeconds: 600,
    look: (base) => createLook(lookOptions(world, base)), now, log: createFileStepLog(runsFolder, now),
  });
  const looks: number[] = [];
  const app = await startApp({
    root, settingsFile, node: "node.exe", script: "main.js", loadPlace: async () => place, approvals, processes: guard.seams.processes,
    seams: { guard: guard.seams, clock: { now, sleep: async () => {} } }, now,
    async look() {
      looks.push(time.now);
      const { checkedAt, triedAt } = await approvals().refresh(await findSeenPulls({ runsFolder }));
      return checkedAt === triedAt ? undefined : "GitHub did not answer";
    },
    allowance: async () => ({ remaining: 5_000, resetAt: now() }),
    writePages: async () => void (await writeDashboard(place)),
    ...options?.({ root, stateFolder, settingsFile, world, time }),
  });
  onTestFinished(() => app.close().catch(() => {}));
  const { port } = app.server;
  const origin = `http://127.0.0.1:${port}`;
  const get = (address: string, headers: Asked["headers"] = {}) => ask(port, address, { headers });
  const secret = /name="nightshift-secret" content="([0-9a-f]{64})"/.exec((await get("/")).body)?.[1] ?? /name="nightshift-secret" content="([0-9a-f]{64})"/.exec((await get("/setup")).body)?.[1] ?? "";
  const own = { "x-nightshift-secret": secret };
  /** Presses a button as the page does. */
  const press = async (action: string, values: object = {}, changed: Asked = {}) => {
    const answer = await ask(port, `/do/${action}`, {
      method: "POST", body: JSON.stringify(values), ...changed, headers: { origin, "content-type": "application/json", ...own, ...changed.headers },
    });
    return { ...answer, reply: JSON.parse(answer.body || "{}") as { said?: string; ask?: string; values?: Record<string, string>; go?: string } };
  };
  /** The newest pieces of a page, after the files were surely read again. */
  const blocks = async (view = "start"): Promise<Map<string, string>> => {
    time.now += 1_500;
    const { status, body } = await get(`/state?view=${encodeURIComponent(view)}`, own);
    if (status !== 200) {
      throw new Error(`status ${status}: ${body}`);
    }
    return new Map((JSON.parse(body) as { blocks: { id: string; text: string }[] }).blocks.map(({ id, text }) => [id, text]));
  };
  return { app, root, stateFolder, runsFolder, settingsFile, folder: path.basename(folder), shiftFolder: folder, log, world, time, guard, place, approvals, looks, port, origin, secret, own, get, press, blocks };
}

export async function writeState(stateFolder: string, name: string, value: object): Promise<void> {
  await mkdir(stateFolder, { recursive: true });
  await writeFile(path.join(stateFolder, name), JSON.stringify(value));
}

export type { JobState };
