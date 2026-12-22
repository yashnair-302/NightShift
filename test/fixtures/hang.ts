/*
 * Stands in for gh and Docker, and never answers in time:
 *   node hang.ts <the program's own arguments>
 * Each call adds a line to called.txt in the current folder. Programs start in the temporary folder, so a test that
 * counts the calls gives its process a temporary folder of its own.
 */
import { appendFileSync } from "node:fs";

appendFileSync("called.txt", "called\n");
setTimeout(() => {}, 120_000);
