/* The small web server of the app. Only this computer reaches it, and only the app's own pages may read from it or press a button. */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Refused, type AppActions, type Reply, type Values } from "./app-actions.ts";
import { linesAfter, shiftPage, startPage, type AppNow } from "./app-pages.ts";
import { APP_SCRIPT } from "./app-script.ts";
import { readJobs, type AppState, type StateReader } from "./app-state.ts";
import { APP_STYLE } from "./app-style.ts";
import { APP_POLICY, writeAppPage, type Block } from "./html.ts";
import { PAGE_STYLE } from "./page-style.ts";
import { nameJob, simplify } from "./simple-words.ts";

const HOST = "127.0.0.1";
const LONGEST_BODY = 2_048;
export const SECRET_HEADER = "x-nightshift-secret";
const HEADERS = {
  "content-security-policy": APP_POLICY, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store",
  "cross-origin-resource-policy": "same-origin", "cross-origin-opener-policy": "same-origin", "x-frame-options": "DENY",
};

export interface AppServer {
  port: number;
  address: string;
  close(): Promise<void>;
}

export interface ServerOptions {
  reader: StateReader;
  actions: AppActions;
  stateFolder: string;
  /** What the app does at this moment, beside the files. */
  appNow: () => Promise<AppNow>;
  /** A visible page asked for its newest state. `isBack`: the user just came to it. */
  onPage: (isBack: boolean) => void;
  onError: (error: Error) => void;
  /** Another page of the app by its name, such as the setup, or undefined if there is no such page now. */
  morePages?: (view: string, state: AppState) => Promise<{ title: string; blocks: Block[] } | undefined>;
  /** Whether the start page has nothing to show yet, so that another page opens instead. */
  firstPage?: (state: AppState) => "/setup" | undefined;
}

function statusOf(error: unknown): number {
  if (error instanceof Rejected) {
    return error.status;
  }
  return error instanceof Refused ? 400 : 500;
}

/** A request that is not answered, with the status that says why. */
class Rejected extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const isSameSecret = (given: unknown, secret: string): boolean => {
  const [one, other] = [Buffer.from(typeof given === "string" ? given : ""), Buffer.from(secret)];
  return one.length === other.length && timingSafeEqual(one, other);
};

async function readBody(request: IncomingMessage): Promise<Values> {
  if (Number(request.headers["content-length"] ?? "0") > LONGEST_BODY) {
    throw new Rejected(413, "This is too long.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > LONGEST_BODY) {
      throw new Rejected(413, "This is too long.");
    }
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Rejected(400, "This is not a request of the app.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.values(value).every((one) => typeof one === "string")) {
    throw new Rejected(400, "This is not a request of the app.");
  }
  return value as Values;
}

export async function startServer(options: ServerOptions): Promise<AppServer> {
  const { reader, actions, stateFolder, appNow, onPage, onError, morePages = async () => undefined, firstPage = () => undefined } = options;
  const secret = randomBytes(32).toString("hex");
  let origin = "";

  /** The pieces of a page. Only a shift that is in the current list has one. */
  const pageFor = async (view: string): Promise<{ title: string; blocks: Block[] }> => {
    const state = await reader.read();
    const app = await appNow();
    if (view === "start") {
      return { title: "NightShift", blocks: startPage(state, app) };
    }
    const more = await morePages(view, state);
    if (more !== undefined) {
      return more;
    }
    const shift = state.shifts.find(({ folder }) => folder === view);
    if (shift === undefined) {
      throw new Rejected(404, "There is no such page.");
    }
    return { title: "NightShift report", blocks: shiftPage(shift, await reader.paragraph(shift.folder), state, app) };
  };

  const readLines = async (after: number): Promise<{ last: number; lines: string[]; shift: string }> => {
    const { activity } = await reader.read();
    if (activity.is !== "running") {
      return { last: 0, lines: [], shift: "" };
    }
    const { record } = activity.shift;
    const { jobs } = await readJobs(stateFolder, record);
    return { ...linesAfter(await reader.log(record.folder), after, (id) => (jobs.has(id) ? nameJob(jobs.get(id)!) : undefined)), shift: record.folder };
  };

  const assertHost = ({ headers }: IncomingMessage): void => {
    // Another name for this computer could come from a page that points its own name here.
    if (headers.host !== origin.slice("http://".length)) {
      throw new Rejected(403, "This address is not the app's own.");
    }
    const site = headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") {
      throw new Rejected(403, "Only the app's own pages may ask for this.");
    }
  };

  const assertOwnPage = ({ headers }: IncomingMessage): void => {
    if (!isSameSecret(headers[SECRET_HEADER], secret)) {
      throw new Rejected(403, "This page is from an earlier start of NightShift.");
    }
  };

  const send = (response: ServerResponse, status: number, type: string, body: string, more: Record<string, string> = {}): void => {
    response.writeHead(status, { ...HEADERS, "content-type": `${type}; charset=utf-8`, ...more });
    response.end(body);
  };
  const sendJson = (response: ServerResponse, status: number, value: object): void => send(response, status, "application/json", JSON.stringify(value));

  const answerGet = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const asked = request.url ?? "/";
    // A path with dots in it would be read as another one than was asked for.
    if (!URL.canParse(asked, origin) || new URL(asked, origin).pathname !== asked.split("?")[0]) {
      throw new Rejected(404, "There is no such page.");
    }
    const url = new URL(asked, origin);
    if (url.pathname === "/app.css") {
      return send(response, 200, "text/css", `${PAGE_STYLE}${APP_STYLE}`);
    }
    if (url.pathname === "/app.js") {
      return send(response, 200, "text/javascript", APP_SCRIPT);
    }
    if (url.pathname === "/state") {
      assertOwnPage(request);
      onPage(url.searchParams.get("back") === "1");
      return sendJson(response, 200, await pageFor(url.searchParams.get("view") ?? ""));
    }
    if (url.pathname === "/log") {
      assertOwnPage(request);
      const after = Number(url.searchParams.get("after") ?? "0");
      if (!Number.isSafeInteger(after) || after < 0) {
        throw new Rejected(400, "This is no place in the log.");
      }
      return sendJson(response, 200, await readLines(after));
    }
    const other = url.pathname === "/" ? firstPage(await reader.read()) : undefined;
    if (other !== undefined) {
      return send(response, 302, "text/plain", "", { location: other });
    }
    // The name is only compared with the names in the current list and is never part of a path.
    const view = url.pathname === "/" ? "start" : /^\/(?:shift\/([\dT-]{1,40})|(setup))$/.exec(url.pathname)?.slice(1).find((name) => name !== undefined);
    if (view === undefined) {
      throw new Rejected(404, "There is no such page.");
    }
    onPage(true);
    return send(response, 200, "text/html", writeAppPage({ ...(await pageFor(view)), view, secret }));
  };

  const answerPost = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.headers.origin !== origin) {
      throw new Rejected(403, "Only the app's own pages may press a button.");
    }
    assertOwnPage(request);
    const action = /^\/do\/([a-z-]{1,30})$/.exec(request.url ?? "")?.[1];
    if (action === undefined) {
      throw new Rejected(404, "There is no such button.");
    }
    if (request.headers["content-type"] !== "application/json") {
      throw new Rejected(415, "This is not a request of the app.");
    }
    const reply: Reply = await actions.perform(action, await readBody(request));
    sendJson(response, 200, reply);
  };

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      assertHost(request);
      if (request.method !== "GET" && request.method !== "POST") {
        throw new Rejected(405, "This is not a request of the app.");
      }
      await (request.method === "GET" ? answerGet(request, response) : answerPost(request, response));
    } catch (error) {
      const status = statusOf(error);
      if (status === 500) {
        onError(error as Error);
      }
      if (!response.headersSent) {
        const words = simplify((error as Error).message, "shift");
        sendJson(response, status, { said: status === 500 ? `That did not work. ${words.includes("report.md") ? "Try it again in a moment." : words}` : (error as Error).message });
      }
    }
  };

  const server = createServer((request, response) => void answer(request, response));
  server.listen(0, HOST);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  origin = `http://${HOST}:${port}`;
  return {
    port, address: `${origin}/`,
    async close() {
      const closed = once(server, "close");
      server.close();
      // The last answer is on its way already, and an idle page must not hold the app open.
      server.closeIdleConnections();
      setTimeout(() => server.closeAllConnections(), 500).unref();
      await closed;
    },
  };
}
