import type { Api, Model, ModelAuth, ModelThinkingLevel, Usage } from "@super-pi/ai";
import type { VerificationSpec } from "./verification-schema.ts";

// Separate from maxConcurrent (model calls) and maxTasks (stable team identities).
export const MAX_RESIDENT_WORKERS = 4;
export const READY_MS = 30_000;
export const CLOSE_MS = 5_000;
export const POST_BYTES = 4096;
export const PAGE_BYTES = 16 * 1024;
export const BOARD_BYTES = 1024 * 1024;
export const BOARD_RECORDS = 1024;
export const MAX_REPAIR_ROUNDS = 3;
export const MAX_PEER_HANDOFFS = MAX_RESIDENT_WORKERS * MAX_REPAIR_ROUNDS;
export const SLOW_RESPONSE_MS = 5 * 60_000;
export const STALLED_WORK = "Peer dispatch paused. No work was sent. End this turn and await a new coordinator assignment.";
export const REPAIR_BUSY = "[REPAIR_BUSY] Only one repair can run at a time. The first request still stands. Defer other findings until recheck.";
export class RepairBusy extends Error {
	constructor() { super(REPAIR_BUSY); }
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
export type PostKind = "note" | "work" | "repair" | "blocked" | "approval" | "dispute" | "verification_request";
export interface Post { to: string; kind: PostKind; text: string; evidence?: string; verification?: VerificationSpec }
export type BoardOperation = { op: "post"; post: Post } | { op: "read"; cursor?: string };
export type Result = { status: "done" | "waiting" | "blocked"; text: string } | { status: "quota" | "failed" };
export type ParentPacket =
	| { op: "start"; model: Model<Api>; workerId: string; systemPrompt: string; shared: boolean; thinking: ModelThinkingLevel }
	| { op: "turn"; id: number; prompt: string }
	| { op: "auth"; id: number; value: ModelAuth }
	| { op: "board"; id: number; value: string; rejected: boolean }
	| { op: "stop" };
export type ChildPacket =
	| { op: "ready" }
	| { op: "error" }
	| { op: "auth"; id: number }
	| { op: "board"; id: number; action: BoardOperation }
	| { op: "usage"; id: number; usage: Usage }
	| { op: "result"; id: number; result: Result };
