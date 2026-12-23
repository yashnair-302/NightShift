/*
 * Runs `shift` or `resume` in a real process of its own, with gh and Docker as stand-ins, with an empty SonarQube and without a real
 * scheduled task:
 *   node shift-process.ts <arguments>
 * NIGHTSHIFT_TEST_SERVICES names the folder of the stand-ins.
 */
import { runCli } from "../../src/cli.ts";
import { createProcesses } from "../../src/shift-process.ts";
import { fakeGuard, LONG_AGO_MS } from "../fake-guard.ts";
import { seamsFor } from "../fake-services.ts";

const folder = process.env["NIGHTSHIFT_TEST_SERVICES"]!;
globalThis.fetch = async () => Response.json({ paging: { total: 0 }, issues: [] });

const { tasks } = fakeGuard().seams;
process.exitCode = await runCli(process.argv.slice(2), process.cwd(), {
  ...seamsFor(folder, folder), guard: { tasks, processes: createProcesses(false), uptimeMs: () => LONG_AGO_MS },
});
