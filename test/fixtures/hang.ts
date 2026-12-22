/*
 * Stands in for gh and Docker, and never answers in time:
 *   node hang.ts <file> <the program's own arguments>
 * Each call adds a line to the file.
 */
import { appendFileSync } from "node:fs";

appendFileSync(process.argv[2]!, "called\n");
setTimeout(() => {}, 120_000);
