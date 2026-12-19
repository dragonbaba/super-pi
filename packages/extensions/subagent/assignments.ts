import { Type } from "typebox";
import { MAX_FIELD_CHARS, MAX_TASK_CHARS } from "@super-pi/coding-agent/internal/tasks/assignment-limits";

export { MAX_TASK_CHARS };
const SCOPE_LABEL = "\n\nScope: ";
const DELIVERABLE_LABEL = "\nDeliverable: ";
const STOP_LABEL = "\nStop condition: ";
const FIELDS = ["scope", "deliverable", "stopCondition"] as const;
const REQUIRED_ASSIGNMENT = "Define agent, task, scope, deliverable and stopCondition together before launch.";

export const assignmentProperties = {
	scope: Type.String({ minLength: 1, maxLength: MAX_FIELD_CHARS, description: "Required: exact files, subsystem or question in scope; exclusions where needed. Does not grant file permissions." }),
	deliverable: Type.String({ minLength: 1, maxLength: MAX_FIELD_CHARS, description: "Required: concrete result the parent can verify; concise findings with evidence locations, plan, or scoped changes and checks." }),
	stopCondition: Type.String({ minLength: 1, maxLength: MAX_FIELD_CHARS, description: "Required: observable completion condition and an early handoff point for long work. Plan a bounded phase before delegation; return completed/remaining work before checkpoint capacity is exhausted, and report blockers without expanding scope." }),
};

export interface Assignment {
	task?: string;
	scope?: string;
	deliverable?: string;
	stopCondition?: string;
}

/** Admission only: validate the whole bounded batch before discovering or starting children. */
export function assertAssignments(input: unknown): void {
	if (!input || typeof input !== "object") throw new Error(`No subagent was started. ${REQUIRED_ASSIGNMENT}`);
	const params = input as { tasks?: unknown; chain?: unknown };
	if (Array.isArray(params.tasks)) {
		for (let i = 0; i < params.tasks.length; i++) assertAssignment(params.tasks[i], `tasks[${i}]`);
	} else if (Array.isArray(params.chain)) {
		for (let i = 0; i < params.chain.length; i++) assertAssignment(params.chain[i], `chain[${i}]`);
	} else assertAssignment(input, "single assignment");
}

function assertAssignment(value: unknown, label: string): void {
	const item = value as (Assignment & { agent?: string }) | null;
	if (typeof item?.agent !== "string" || !item.agent.trim()) throw new Error(`Subagent ${label} requires a registered agent role. ${REQUIRED_ASSIGNMENT} No task was started.`);
	if (typeof item.task !== "string" || !item.task.trim()) throw new Error(`Subagent ${label} requires a nonblank task objective. ${REQUIRED_ASSIGNMENT} No task was started.`);
	for (const key of FIELDS) {
		const field = item?.[key];
		if (typeof field !== "string" || !field.trim() || field.length > MAX_FIELD_CHARS) {
			throw new Error(`Subagent ${label} field ${key} must be nonblank text of at most ${MAX_FIELD_CHARS} characters. ${REQUIRED_ASSIGNMENT} No task was started.`);
		}
	}
	assertAssignmentLength(item, item.task);
}

function assertAssignmentLength(item: Assignment, task: string): void {
	const length = task.length + item.scope!.length + item.deliverable!.length + item.stopCondition!.length + SCOPE_LABEL.length + DELIVERABLE_LABEL.length + STOP_LABEL.length;
	if (length > MAX_TASK_CHARS) throw new Error(`Subagent task plus responsibility fields exceeds ${MAX_TASK_CHARS} characters; shorten the assignment before launch.`);
}

/** One materialization per launch, including a chain's bounded previous result. */
export function formatAssignment(item: Assignment, task: string): string {
	assertAssignmentLength(item, task);
	return `${task}${SCOPE_LABEL}${item.scope}${DELIVERABLE_LABEL}${item.deliverable}${STOP_LABEL}${item.stopCondition}`;
}

export const CHILD_RESPONSIBILITIES = "You own only this assignment. Follow its objective, scope, deliverable and stop condition within the delegated tools and permissions. Reuse supplied evidence; re-check it only when it may be stale or insufficient. Use available search tools directly without rg/fd version or availability probes; investigate after an actual executable error or a change of execution environment. Do not repeat completed investigation, expand scope, or pursue optional improvements. Use the smallest checks needed to verify the deliverable. Return immediately when done; if blocked, report the blocker, evidence and the smallest next action to the parent. Return concise results, changed files or evidence locations, verification and unresolved issues; omit raw logs and repeated context. Distinguish verified completion from partial work or a blocker so the parent can assess the deliverable. The task has no token, turn or total execution time quota; explicit cancellation, session ownership and provider/transport timeouts still apply.";
