import type { Api, Model, ModelAuth, ModelThinkingLevel, ProviderFailure, Usage } from "@super-pi/ai";
import type { VerificationSpec } from "./verification-schema.ts";

export const IDLE_WORKER_MS = 5 * 60_000;
export const READY_MS = 30_000;
export const CLOSE_MS = 5_000;
export const POST_BYTES = 4096;
export const REPORT_BYTES = 16 * 1024;
export const PAGE_BYTES = 16 * 1024;
export const BOARD_BYTES = 1024 * 1024;
export const BOARD_RECORDS = 1024;
export const VERIFICATION_RECEIPTS = BOARD_BYTES / PAGE_BYTES;
export const SLOW_RESPONSE_MS = 5 * 60_000;
export const REPAIR_PAUSED = "Repair paused for coordinator review. No work was sent. End this turn.";
export const STALLED_WORK = "Peer dispatch paused. No work was sent. End this turn and await a new coordinator assignment.";
export const AUTHOR_READY = 'board_post({to:"coordinator",kind:"note",text:"<brief readiness summary>",wait:true})';
export const REPAIR_BUSY = "[REPAIR_BUSY] Only one repair can run at a time. The first request still stands. Defer other findings until recheck.";
const boardErrors = Object.freeze({
	verification_id: "[VERIFICATION_ID] Unknown or expired ID. Nothing submitted now. Do not resubmit old work. For a new check only, use nextVerificationId from the last acknowledged board_read page.",
	verification_busy: "[VERIFICATION_BUSY] Pending requests or unread verification pages. No new request admitted. Acknowledge your pages and return control to the coordinator. Do not poll.",
	verification_conflict: "[VERIFICATION_CONFLICT] Mixed outcomes or a non-implementation diagnosis. No repair sent. Report the conflicting evidence to the coordinator. Do not retry.",
	verification_cwd: "[VERIFICATION_CWD] Command cwd must be workspace-relative. Use . for the project root. No command ran.",
	verification_input: "[VERIFICATION_INPUT] Supply a valid input file path. Sandbox inputs must be workspace-relative. No command ran.",
	repair_busy: REPAIR_BUSY,
	no_block: "[NO_BLOCK] Only your active ordinary blocker can be resolved. A note is informational. End the turn for a pending approval or verification.",
	work_to_coordinator: "[WORK_TO_COORDINATOR] Work assigns a new task. For author readiness use " + AUTHOR_READY + ".",
	repair_evidence: "[REPAIR_EVIDENCE] Only a verifier's repair accepts evidence. Put readiness details in note text.",
	author_work: "[AUTHOR_WORK] Only a verifier can request repair from a waiting author. Use a note for information.",
	ack_work: "[ACK_WORK] Read and acknowledge outstanding work with board_read({cursor}) before requesting repair.",
});
type BoardCode = keyof typeof boardErrors;
function knownCode(code: string): code is BoardCode {
	return typeof code === "string" && Object.hasOwn(boardErrors, code);
}
export class BoardRejection extends Error {
	readonly code: BoardCode;
	constructor(code: BoardCode) {
		super(boardErrors[code]);
		this.code = code;
	}
}
export function boardRejectionCode(error: unknown): string {
	return error instanceof BoardRejection && knownCode(error.code) ? error.code : "";
}
export function boardRejectionMessage(code: string): string {
	return knownCode(code) ? boardErrors[code] : "Board request denied";
}

/** At most one outstanding command and one nested request per child. Never used for progress. */
export class Pending<T> {
	resolve!: (value: T) => void;
	reject!: (error: Error) => void;
	readonly promise = new Promise<T>((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
}

export const workerApis = [
	"openai-completions", "openai-responses", "openai-codex-responses", "anthropic-messages", "google-generative-ai",
] as const;
export function supportsWorkerApi(api: Api): boolean {
	return (workerApis as readonly string[]).includes(api);
}
export type PostKind = "note" | "work" | "repair" | "blocked" | "resolved" | "approval" | "dispute" | "verification_request";
export interface Counterexample { input: string; expected: string; actual: string }
export interface Post {
	to: string; kind: PostKind; text: string; evidence?: string; verification?: VerificationSpec;
	counterexample?: Counterexample; checkId?: string;
}
// The request policy describes what the worker configured, not a count of packets sent by an SDK.
export const workerTransport = "sse";
export const workerMaxRetries = 0;
export interface WorkerDiagnostic {
	readonly transport: typeof workerTransport;
	readonly maxRetries: typeof workerMaxRetries;
	readonly phase?: "initial" | "after-tools" | "after-ready-note";
	readonly historyLimit?: true;
	readonly httpStatus?: number;
	readonly code?: string;
}
export type BoardOperation = { op: "post"; post: Post } | { op: "read"; cursor?: string };
export type Result = { status: "done" | "waiting" | "blocked"; text: string; originalBytes?: number; cold?: true; contextLimit?: true; interrupted?: true }
	| { status: "quota" | "failed"; failure?: ProviderFailure; diagnostic?: WorkerDiagnostic; resumable?: true };
/** Only the resolved request fields cross IPC. Never forward the provider environment. */
export interface WorkerAuth extends ModelAuth {
	azureDeploymentName?: string;
}

export type ParentPacket =
	| { op: "start"; model: Model<Api>; workerId: string; systemPrompt: string; shared: boolean; thinking: ModelThinkingLevel }
	| { op: "turn"; id: number; prompt: string }
	| { op: "auth"; id: number; value: WorkerAuth }
	| { op: "interrupt"; id: number; progress: number }
	| { op: "board"; id: number; value: string; rejected: boolean }
	| { op: "stop" };
export type ChildPacket =
	| { op: "ready" }
	| { op: "error" }
	| { op: "auth"; id: number }
	| { op: "progress"; id: number; progress: number }
	| { op: "board"; id: number; action: BoardOperation }
	| { op: "usage"; id: number; usage: Usage }
	| { op: "result"; id: number; result: Result };
