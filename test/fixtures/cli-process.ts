/*
 * Runs one NightShift command in its own process and its current folder, with gh and Docker that never answer, for the
 * lock test:
 *   node cli-process.ts <arguments>
 */
import { fileURLToPath } from "node:url";
import { runCli } from "../../src/cli.ts";
import { fakeGuard } from "../fake-guard.ts";

const hang = [fileURLToPath(new URL("./hang.ts", import.meta.url))];

process.exitCode = await runCli(process.argv.slice(2), process.cwd(), { ghArguments: hang, dockerArguments: hang, guard: fakeGuard().seams });
