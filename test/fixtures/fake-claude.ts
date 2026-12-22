/*
 * Stands in for Claude Code, so no test calls an AI model:
 *   node fake-claude.ts <plan folder> <Claude Code's own arguments>
 * The n-th run does what the n-th entry of plan.json says. Every run is recorded in runs.jsonl.
 * The Skeptic has its own skeptic.json and skeptic.jsonl, and approves when its plan has no more entries.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";

export interface FakeAnswer {
  /** The text of the answer, or of the error. */
  result?: string;
  isError?: boolean;
  exitCode?: number;
  /** The estimated cost of the run; without it Claude Code names none. */
  costUsd?: number;
  stderr?: string;
  /** Printed instead of the usual JSON. */
  stdout?: string;
  hang?: boolean;
}

export interface RecordedAnswer {
  args: string[];
  env: Record<string, string>;
  stdin: string;
  filesInFolder: string[];
}

const [folder = "", ...args] = process.argv.slice(2);
const stdin = await text(process.stdin);
const isSkeptic = args.at(-1)?.startsWith("You are the Skeptic") ?? false;
const planFile = path.join(folder, isSkeptic ? "skeptic.json" : "plan.json");
const usual: FakeAnswer = isSkeptic ? { result: JSON.stringify({ verdict: "approve", reason: "Nothing is wrong." }) } : {};
const runs = path.join(folder, isSkeptic ? "skeptic.jsonl" : "runs.jsonl");
const count = existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n").length : 0;
const answers = existsSync(planFile) ? JSON.parse(readFileSync(planFile, "utf8")) as FakeAnswer[] : [];
const plan = answers[count] ?? usual;
const entry: RecordedAnswer = { args, env: process.env as Record<string, string>, stdin, filesInFolder: readdirSync(".") };
appendFileSync(runs, `${JSON.stringify(entry)}\n`);

if (plan.hang) {
  setInterval(() => {}, 1_000);
} else {
  const usage = { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 };
  process.stderr.write(plan.stderr ?? "");
  process.stdout.write(plan.stdout ?? JSON.stringify({
    type: "result", is_error: plan.isError ?? false, result: plan.result ?? "", usage, total_cost_usd: plan.costUsd,
  }));
  process.exitCode = plan.exitCode ?? 0;
}
