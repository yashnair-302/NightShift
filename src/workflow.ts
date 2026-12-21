import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowEdge,
  type AgentWorkflowNode,
  type AgentWorkflowRunInput,
  type JsonObject,
  type JsonValue,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { initialState, MAX_ATTEMPTS, type Job, type JobState, type StepName } from "./job.ts";
import type { Step } from "./steps.ts";

const STEP_NAMES: readonly StepName[] = [
  "claim", "worktree", "fix", "tests", "skeptic", "push", "babysit", "retry", "merge", "park", "log",
];

/**
 * Omega gives a loop's first step the same input on every pass, so the fix step also asks for the retry
 * decision. It is null on the first pass.
 */
const FIX_ARGUMENTS: JsonObject = {
  content: "{{nodes.worktree.content}}",
  retry: "{{nodes.retry.content}}",
};

function node(name: StepName): AgentWorkflowNode {
  return { id: name, kind: "tool", config: { tool: name, ...(name === "fix" ? { arguments: FIX_ARGUMENTS } : {}) } };
}

function next(source: StepName, target: StepName): AgentWorkflowEdge {
  return { id: `${source}-${target}`, source, target };
}

/** A step that went well goes on to `target`; one that did not goes to the retry decision. */
function check(source: StepName, target: StepName): AgentWorkflowEdge[] {
  const path = "output.content.passed";
  return [
    { ...next(source, target), condition: { path, equals: true } },
    { ...next(source, "retry"), condition: { path, equals: false } },
  ];
}

const GIVE_UP = { path: "output.content.canRetry", equals: false };

export const jobWorkflow: AgentWorkflow = {
  id: "nightshift-job",
  name: "NightShift job",
  version: "3",
  entryNodeIds: ["claim"],
  outputNodeId: "log",
  nodes: STEP_NAMES.map(node),
  edges: [
    next("claim", "worktree"),
    next("worktree", "fix"),
    ...check("fix", "tests"),
    ...check("tests", "skeptic"),
    ...check("skeptic", "push"),
    ...check("push", "babysit"),
    ...check("babysit", "merge"),
    { ...next("retry", "fix"), loop: { until: GIVE_UP, maxPasses: MAX_ATTEMPTS } },
    { ...next("retry", "park"), condition: GIVE_UP },
    ...check("merge", "log"),
    next("park", "log"),
  ],
};

/** The state a step receives: the retry decision if there is one, else the previous step's output. */
function stateFrom(input: JsonObject): JobState {
  return (input["retry"] ?? input["content"]) as JobState;
}

function toolFor(name: StepName, step: Step): ToolDefinition {
  return {
    name,
    description: `NightShift ${name} step`,
    inputSchema: { type: "object" },
    execute: (input) => step(stateFrom(input)),
  };
}

export type SaveCheckpoint = (checkpoint: AgentWorkflowCheckpoint) => Promise<void>;

function createRunner(steps: Record<StepName, Step>, onCheckpoint: SaveCheckpoint): AgentWorkflowRunner {
  const tools = new ToolRegistry();
  for (const name of STEP_NAMES) {
    tools.register(toolFor(name, steps[name]));
  }
  // Our checkpoint is the only record of progress and an interrupted step must run again, so Omega's tool
  // journal, which would refuse to repeat it, stays off.
  return new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    journal: false,
    durability: "sync",
    onCheckpoint,
  });
}

/** Runs a job from its checkpoint, or from the start without one. Returns the error text if a step failed. */
export async function runWorkflow(
  job: Job,
  checkpoint: AgentWorkflowCheckpoint | null,
  steps: Record<StepName, Step>,
  save: SaveCheckpoint,
): Promise<string | undefined> {
  const runner = createRunner(steps, save);
  const input: AgentWorkflowRunInput = { input: { content: initialState(job) } };
  const output = checkpoint === null
    ? await runner.run(jobWorkflow, input)
    : await runner.resume(jobWorkflow, input, { checkpoint });
  if (output.status === "succeeded") {
    return undefined;
  }
  return output.steps.findLast((step) => step.error !== undefined)?.error ?? `Workflow ended as ${output.status}.`;
}

function field(value: JsonValue | undefined, key: string): JsonValue | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value[key] : undefined;
}

/** The job's final state once its last step is checkpointed, else undefined. */
export function finalStateOf(checkpoint: AgentWorkflowCheckpoint | null): JobState | undefined {
  const content = field(field(checkpoint?.state["nodes"], "log"), "content");
  return content === undefined || content === null ? undefined : (content as JobState);
}
