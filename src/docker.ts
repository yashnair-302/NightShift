import { lastLines } from "./outcome.ts";
import type { ProgramRun, RunProgram } from "./program.ts";
import { SetupError } from "./setup-error.ts";

export const ANSWER_LIMIT_MS = 60_000;
const STATE_FORMAT = "{{.State.Running}} {{.State.Paused}} {{.State.StartedAt}}";

export interface ContainerCommand {
  command: readonly string[];
  timeLimitMs: number;
  folder?: string;
  variables?: Record<string, string>;
  inputFile?: string;
  mostBytes?: number;
}

/** Docker does not answer, or the container does not run. Outside a shift that is a setup problem; a shift waits for it. */
export class ContainerAway extends SetupError {
  override name = "ContainerAway";
  /** What is wrong, without the advice for a person who is there. */
  readonly problem: string;

  constructor(problem: string, advice: string) {
    super(`${problem} ${advice}`);
    this.problem = problem;
  }
}

/** The container was started again while something ran in it, so that work has no result. */
export class ContainerRestarted extends Error {
  override name = "ContainerRestarted";
}

/** One running container. There is no way here to start, stop or change a container or an image. */
export interface Container {
  /** When the container was started. Throws a ContainerAway if Docker does not answer or it is not running. */
  startedAt(): Promise<string>;
  exec(command: ContainerCommand): Promise<ProgramRun>;
}

export function createContainer(docker: RunProgram, name: string): Container {
  return {
    async startedAt() {
      const run = await docker(["container", "inspect", "--format", STATE_FORMAT, name], { timeLimitMs: ANSWER_LIMIT_MS });
      if (run.startProblem !== undefined) {
        throw new SetupError(`Docker cannot be started (${run.startProblem}). Check "dockerExecutable".`);
      }
      if (run.timedOut) {
        throw new ContainerAway("Docker does not answer.", "Start Docker Desktop, then start the crew again.");
      }
      if (run.exitCode !== 0) {
        throw new ContainerAway(`Docker or the container ${name} does not answer.`, `Start both, then start the crew again. ${lastLines(run.stderr)}`);
      }
      const [running, paused, startedAt = ""] = run.stdout.trim().split(" ");
      if (running !== "true" || paused !== "false") {
        throw new ContainerAway(`The container ${name} is not running.`, "Start it, then start the crew again.");
      }
      return startedAt;
    },
    exec({ command, timeLimitMs, folder, variables = {}, inputFile, mostBytes }) {
      const args = [
        "exec",
        ...(inputFile === undefined ? [] : ["--interactive"]),
        ...(folder === undefined ? [] : ["--workdir", folder]),
        ...Object.entries(variables).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
        name,
        ...command,
      ];
      return docker(args, {
        timeLimitMs,
        ...(inputFile === undefined ? {} : { inputFile }),
        ...(mostBytes === undefined ? {} : { mostBytes }),
      });
    },
  };
}
