import { createHash } from "node:crypto";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { realLocation } from "./paths.ts";
import { SetupError } from "./setup-error.ts";

const NAME_LENGTH = 32;

export interface StateLock {
  release(): Promise<void>;
}

export type LockState = (stateFolder: string) => Promise<StateLock>;

/** The name for everything that belongs to one state folder, made from the folder's real path. */
export async function lockName(stateFolder: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  const real = await realLocation(stateFolder);
  // Windows sees no difference between capital and small letters.
  const hash = createHash("sha256").update(platform === "win32" ? real.toLowerCase() : real).digest("hex").slice(0, NAME_LENGTH);
  return `nightshift-${hash}`;
}

/**
 * Windows removes a named pipe with its process, and Linux an abstract socket, which starts with a zero byte. Other systems
 * have neither, so there the socket is a file. `use` tells a second lock of the same folder from the first one.
 */
export async function lockAddress(stateFolder: string, platform: NodeJS.Platform = process.platform, use = ""): Promise<string> {
  const name = `${await lockName(stateFolder, platform)}${use}`;
  if (platform === "win32") {
    return `\\\\.\\pipe\\${name}`;
  }
  return platform === "linux" ? `\0${name}` : path.join(tmpdir(), `${name}.sock`);
}

const codeOf = (error: unknown): unknown => (error as NodeJS.ErrnoException).code;

/** Undefined if another process holds the address. */
async function listen(address: string): Promise<Server | undefined> {
  const server = createServer((socket) => socket.destroy());
  server.listen(address);
  try {
    await once(server, "listening");
  } catch (error) {
    if (codeOf(error) === "EADDRINUSE") {
      return undefined;
    }
    throw error;
  }
  // Whatever goes wrong with a visitor later, the lock stays.
  server.on("error", () => {});
  // The lock ends with the process, and must not keep it alive.
  server.unref();
  return server;
}

/** Whether nobody listens at a socket file any more, because its process was killed. */
async function isLeftover(address: string): Promise<boolean> {
  const socket = connect(address);
  try {
    await once(socket, "connect");
    return false;
  } catch (error) {
    return codeOf(error) === "ECONNREFUSED";
  } finally {
    socket.destroy();
  }
}

/** Undefined if another process holds the lock at this address. */
async function take(address: string): Promise<StateLock | undefined> {
  let server = await listen(address);
  if (server === undefined && address.startsWith("/") && (await isLeftover(address))) {
    await rm(address, { force: true });
    server = await listen(address);
  }
  const held = server;
  return held && {
    release: () => new Promise((resolve) => {
      held.close(() => resolve());
    }),
  };
}

/** Lets only one process at a time work with a state folder. It writes nothing in there, and nothing is left to clean up. */
export const lockState: LockState = async (stateFolder) => {
  const lock = await take(await lockAddress(stateFolder));
  if (lock === undefined) {
    throw new SetupError(`Another NightShift run already works with ${stateFolder}. Only one shift or single job may do so at a time, so this one ends without changing anything. Wait until the other one ends, or stop it.`);
  }
  return lock;
};

/** Lets only one guard at a time look after a state folder. It does not get in the way of a shift. */
export const lockGuard = async (stateFolder: string): Promise<StateLock | undefined> => take(await lockAddress(stateFolder, process.platform, "-guard"));

/** Whether a process holds the state folder. It only knocks and never takes the lock, so no start is refused because of it. */
export async function isStateLocked(stateFolder: string): Promise<boolean> {
  const socket = connect(await lockAddress(stateFolder));
  try {
    await once(socket, "connect");
    return true;
  } catch (error) {
    return codeOf(error) !== "ENOENT" && codeOf(error) !== "ECONNREFUSED";
  } finally {
    socket.destroy();
  }
}
