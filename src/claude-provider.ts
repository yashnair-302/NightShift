import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Message, ModelProvider, ModelUsage } from "@future-agi/omega-core";
import { findUsageLimit, isServiceTrouble, isSetupTrouble, lastLines, parseReport } from "./outcome.ts";
import { SetupError } from "./setup-error.ts";

/** With none of these, Claude Code can only use the signed-in plan, never an API key, and learns no other secret. */
const REMOVED_VARIABLES = /^(ANTHROPIC|CLAUDE|GH_|GITHUB_|SONAR)/i;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Claude Code's own words, next to the ones that Tirion passes on. Not yet seen in a real failure. */
const SETUP_WORDS = /\/login\b|not logged in|invalid api key|authentication_error|issue with the selected model/i;
const SERVICE_WORDS = /overloaded|rate_limit_error|connection error|unable to connect|API Error: (429|5\d\d)/i;

/** Not a failure: the same question can be asked again later. */
export class TemporaryProblem extends Error {
  override name = "TemporaryProblem";
  readonly resumeAt: Date | undefined;

  constructor(message: string, resumeAt?: Date) {
    super(message);
    this.resumeAt = resumeAt;
  }
}

export interface ClaudeOptions {
  /** Full path of Claude Code itself, not of a script that starts it. */
  executable: string;
  /** Arguments that go before Claude Code's own; tests use this to run a script instead. */
  leadingArguments?: readonly string[];
  model: string;
  timeLimitSeconds: number;
  now?: () => Date;
}

interface ClaudeRun {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function argumentsFor({ leadingArguments = [], model }: ClaudeOptions, instructions: string): string[] {
  return [
    ...leadingArguments,
    "-p",
    "--output-format", "json",
    "--model", model,
    "--tools", "",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--no-session-persistence",
    "--system-prompt", instructions,
  ];
}

function runClaude(options: ClaudeOptions, instructions: string, task: string, cwd: string): Promise<ClaudeRun> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !REMOVED_VARIABLES.test(name)));
  return new Promise((resolve) => {
    const settings = {
      cwd,
      env,
      maxBuffer: MAX_OUTPUT_BYTES,
      timeout: options.timeLimitSeconds * 1_000,
      killSignal: "SIGKILL" as const,
      windowsHide: true,
    };
    const child = execFile(options.executable, argumentsFor(options, instructions), settings, (error, stdout, stderr) => {
      const started = typeof error?.code !== "string";
      resolve({
        exitCode: error === null ? 0 : Number(error.code ?? 1) || 1,
        stdout,
        // The error's own message would repeat the whole command line.
        stderr: started ? stderr : `spawn ${options.executable} ${error?.code}`,
        timedOut: started && error?.killed === true,
      });
    });
    // Claude Code may end without reading its input; its exit code already tells what happened.
    child.stdin?.on("error", () => {});
    child.stdin?.end(task);
  });
}

function usageFrom(value: unknown): ModelUsage {
  const usage = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const count = (name: string): number => (typeof usage[name] === "number" ? usage[name] : 0);
  const cacheReadInputTokens = count("cache_read_input_tokens");
  const cacheWriteInputTokens = count("cache_creation_input_tokens");
  const inputTokens = count("input_tokens") + cacheReadInputTokens + cacheWriteInputTokens;
  const outputTokens = count("output_tokens");
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, cacheReadInputTokens, cacheWriteInputTokens };
}

/** Says what a failed run means. The text is only read as an error once the run is known to have failed. */
function failureOf(run: ClaudeRun, result: unknown, now: Date): Error {
  const text = stripVTControlCharacters([typeof result === "string" ? result : "", run.stderr].join("\n")).trim();
  const reason = `Claude Code exited with code ${run.exitCode}: ${lastLines(text) || "it gave no reason"}`;
  const limit = findUsageLimit(text, now);
  if (limit !== undefined) {
    return new TemporaryProblem(reason, limit.resumeAt);
  }
  if (isSetupTrouble(text) || SETUP_WORDS.test(text)) {
    return new SetupError(reason);
  }
  return isServiceTrouble(text) || SERVICE_WORDS.test(text) ? new TemporaryProblem(reason) : new Error(reason);
}

function textOf({ content }: Message): string {
  return typeof content === "string"
    ? content
    : content.map((part) => ("text" in part && typeof part.text === "string" ? part.text : "")).join("\n");
}

const isInstruction = ({ role }: Message): boolean => role === "system" || role === "developer";

/** An Omega model provider that answers with Claude Code on the signed-in plan. It is text only and has no tools. */
export function createClaudeProvider(options: ClaudeOptions): ModelProvider {
  const { now = () => new Date(), timeLimitSeconds } = options;
  return {
    id: `claude-code:${options.model}`,
    supports: ["text"],
    async generate({ messages }) {
      const instructions = messages.filter(isInstruction).map(textOf).join("\n\n");
      const task = messages.filter((message) => !isInstruction(message)).map(textOf).join("\n\n");
      const emptyFolder = await mkdtemp(path.join(tmpdir(), "nightshift-agent-"));
      try {
        const run = await runClaude(options, instructions, task, emptyFolder);
        if (run.timedOut) {
          throw new Error(`Claude Code ran past its time limit of ${timeLimitSeconds} seconds and was stopped.`);
        }
        const report = parseReport(run.stdout);
        if (run.exitCode !== 0 || report["is_error"] === true) {
          throw failureOf(run, report["result"], now());
        }
        if (typeof report["result"] !== "string") {
          throw new Error("Claude Code ended without a result.");
        }
        return { content: report["result"], toolCalls: [], usage: usageFrom(report["usage"]) };
      } finally {
        await rm(emptyFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
  };
}
