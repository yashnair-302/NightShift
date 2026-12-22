/*
 * Runs one NightShift command in its own process, with gh and Docker that never answer, for the lock test:
 *   node cli-process.ts <root> <arguments>
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../../src/cli.ts";

const [root = "", ...args] = process.argv.slice(2);
const hang = [fileURLToPath(new URL("./hang.ts", import.meta.url)), path.join(root, "called.txt")];

process.exitCode = await runCli(args, root, { ghArguments: hang, dockerArguments: hang });
