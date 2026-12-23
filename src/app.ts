/* The app: one server for each NightShift folder, a browser that opens on it, and everything that its pages and buttons need. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import path from "node:path";
import { text } from "node:stream/consumers";
import { createActions, type ActionOptions } from "./app-actions.ts";
import { createLooks } from "./app-looks.ts";
import type { AppNow } from "./app-pages.ts";
import { readResults, saveProblem } from "./app-result.ts";
import { startServer, type AppServer, type ServerOptions } from "./app-server.ts";
import { createStateReader, type AppPlace, type AppState } from "./app-state.ts";
import type { Approvals } from "./approvals.ts";
import { spokenClock } from "./local-time.ts";
import { systemFolder } from "./scheduled-task.ts";
import type { TestSeams } from "./services.ts";
import type { ShiftProcesses } from "./shift-process.ts";
import { lockAddress } from "./state-lock.ts";

/** How long a shift may take to show itself after a button started it. */
const START_LIMIT_MS = 90_000;

export interface AppOptions {
  /** The folder with the state and the reports. */
  root: string;
  settingsFile: string;
  node: string;
  script: string;
  loadPlace: () => Promise<AppPlace>;
  approvals: (place: AppPlace) => Approvals;
  /** Asks GitHub and SonarQube what is solved by now. It returns what could not be reached. */
  look: (place: AppPlace) => Promise<string | undefined>;
  allowance: (place: AppPlace) => Promise<{ remaining: number; resetAt: Date }>;
  /** Writes the saved pages again, so that they are as new as the app. */
  writePages: (place: AppPlace) => Promise<void>;
  processes: Pick<ShiftProcesses, "start">;
  seams?: TestSeams;
  now: () => Date;
  /** Another part of the app with a page and actions of its own. */
  setup?: (tools: { forget: () => void; read: () => Promise<AppState>; holdLooks: () => Promise<() => void> }) => {
    actions: NonNullable<ActionOptions["more"]>;
    page: (view: string, state: AppState, busy: ReadonlySet<string>) => ReturnType<NonNullable<ServerOptions["morePages"]>>;
    firstPage: NonNullable<ServerOptions["firstPage"]>;
    whyNot: (state: AppState) => string | undefined;
  };
}

export interface RunningApp {
  server: AppServer;
  /** Comes true once the app was closed with its button or with `close`. */
  closed: Promise<void>;
  close(): Promise<void>;
}

export async function startApp(options: AppOptions): Promise<RunningApp> {
  const { root, settingsFile, node, script, loadPlace, approvals, look, allowance, writePages, processes, seams = {}, now, setup } = options;
  const stateFolder = path.join(root, "state");
  let startedAt: number | undefined;
  const reader = createStateReader({ settingsFile, root, loadPlace, approvals, isStarting: () => startedAt !== undefined, now });

  /** A start is over once the shift runs, or once it said why it does not. */
  const settle = async (): Promise<void> => {
    if (startedAt === undefined) {
      return;
    }
    const { activity } = await reader.read();
    const { problem, solved } = await readResults(stateFolder);
    const hasAnswer = [problem?.at, ...Object.values(solved).filter((one) => one.text !== null).map((one) => one.at)].some((at) => at !== undefined && Date.parse(at) > startedAt!);
    const isLate = now().getTime() - startedAt > START_LIMIT_MS;
    if (activity.is !== "running" && isLate && !hasAnswer) {
      await saveProblem(stateFolder, { at: now().toISOString(), text: "The window of the shift gave no sign of life after its start." });
    }
    if (activity.is === "running" || hasAnswer || isLate) {
      startedAt = undefined;
      reader.forget();
    }
  };

  let close = async (): Promise<void> => {};
  const looks = createLooks({
    now,
    async look() {
      const { place, activity } = await reader.read();
      if (place === undefined) {
        return undefined;
      }
      const problem = await look(place);
      // A running shift writes the pages itself.
      await (activity.is === "idle" ? writePages(place).catch(() => {}) : undefined);
      return problem;
    },
    async allowance() {
      const { place } = await reader.read();
      return place === undefined ? { remaining: Number.POSITIVE_INFINITY, resetAt: now() } : allowance(place);
    },
    onEnd: () => reader.forget(),
  });
  const more = setup?.({ forget: () => reader.forget(), read: () => reader.read(), holdLooks: () => looks.hold() });
  const actions = createActions({
    root, settingsFile, node, script, reader, approvals, processes, seams, now,
    onStart: () => {
      startedAt = now().getTime();
    },
    onChange: () => looks.soon(),
    // The answer to the button must still go out.
    onClose: () => void setTimeout(() => void close(), 100),
    ...(more === undefined ? {} : { more: more.actions }),
  });
  const appNow = async (): Promise<AppNow> => {
    const problem = looks.problem();
    return {
      now: now(), isLooking: looks.isLooking(), busy: new Set(actions.busy),
      lookProblem: problem === undefined ? undefined : `NightShift asks again at ${spokenClock(problem.nextAt.toISOString())}.`,
      ...(more === undefined ? {} : { setup: { whyNot: more.whyNot(await reader.read()) } }),
    };
  };
  const server = await startServer({
    reader, actions, stateFolder, appNow,
    onPage(isBack) {
      if (isBack) {
        looks.soon();
      }
      looks.pageIsOpen();
      void settle().catch(() => {});
    },
    onError: (error) => console.error(`The app: ${error.message}`),
    ...(more === undefined ? {} : { morePages: (view: string, state: AppState) => more.page(view, state, actions.busy), firstPage: more.firstPage }),
  });
  let end = (): void => {};
  const closed = new Promise<void>((resolve) => {
    end = resolve;
  });
  close = async () => {
    await server.close();
    end();
  };
  return { server, closed, close };
}

/** Lets only one app work for a folder. It tells a second one where the first one is. */
export async function claimApp(stateFolder: string, address: () => string): Promise<{ release(): Promise<void> } | { address: string }> {
  const place = await lockAddress(stateFolder, process.platform, "-app");
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.end(address());
  });
  server.listen(place);
  try {
    await once(server, "listening");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") {
      throw error;
    }
    const socket = connect(place);
    socket.setTimeout(5_000, () => socket.destroy(new Error("The running app gives no answer.")));
    return { address: await text(socket) };
  }
  return {
    release: () => new Promise((resolve) => {
      server.close(() => resolve());
    }),
  };
}

/** Only an address that the app itself could have. */
export const isAppAddress = (address: string): boolean => /^http:\/\/127\.0\.0\.1:\d{1,5}\/$/.test(address);

/** Opens the user's own browser, without a shell. */
export async function openBrowser(address: string): Promise<void> {
  if (!isAppAddress(address)) {
    throw new Error("This is no address of the app.");
  }
  const [program, args] = process.platform === "win32" ? [path.win32.join(systemFolder(), "rundll32.exe"), ["url.dll,FileProtocolHandler", address]] : ["xdg-open", [address]];
  const child = spawn(program!, args as string[], { detached: true, stdio: "ignore" });
  await once(child, "spawn");
  child.unref();
}
