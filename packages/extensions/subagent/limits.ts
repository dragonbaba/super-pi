// Compatibility entry; implementation is owned by the native session layer.
export * from "@super-pi/coding-agent/internal/tasks/limits";
import { HARD_MAX_TASKS, type SubagentLimits } from "@super-pi/coding-agent/internal/tasks/limits";

export function describeSubagentLimits(limits: SubagentLimits): string {
	const admission = limits.maxTasks === undefined ? `Up to ${HARD_MAX_TASKS} assignments per request.` :
		`${limits.maxTasks} tasks across running and queued work. Each task releases its slot when it finishes.`;
	return `Subagent scheduling allows ${limits.maxConcurrent} running concurrently. Extra work queues. ${admission}`;
}

export const BACKGROUND_SUBAGENT_GUIDANCE = "Continue independent work or end this turn and wait for the completion report to wake the idle session. Check existing task IDs with tasks or subagent_tasks. Do not resubmit accepted work.";

export const DELEGATION_GUIDANCE = `Delegate only independently useful work; use the fewest agents that cover the work. Give each child one distinct objective, exact scope, existing evidence, verifiable deliverable and stop condition. Scout locates facts; planner produces a plan; reviewer reports actionable defects; worker implements the assigned change. State whether the child's effective tools can run verification commands; the default worker has no shell, so the parent owns command-based verification. Do not launch a role whose output you already have, duplicate investigations, or automatically add planning/review/fix stages. Keep dependencies sequential. For parent-routed subagents, directory, file, and shell permissions are inherited from the parent session (narrowed by role toolset and readOnly); relative paths resolve from the assigned cwd and other directories use absolute paths under the parent's current permission mode. Parent-routed writers share the parent's scope and require foreground or chain execution; a different cwd alone does not isolate them. Use readOnly for parallel/background research. After background acceptance, follow the task receipt. ${BACKGROUND_SUBAGENT_GUIDANCE} Refine a running checkpoint task with tasks steer instead of launching duplicate work. Inspect the result before follow-up: execution ending does not prove the deliverable is accepted. Verify the requested evidence; reuse successful work and assign only unresolved work with the relevant checkpoint or concise handoff. Never replay completed tools or modifications to recover a failure. Require concise results with evidence locations; completion or a blocker ends the assignment.`;
