import { createHash } from "node:crypto";
import { isAbsolute, normalize, sep, win32 } from "node:path";
import { Compile } from "typebox/compile";
import type { SubagentExecution } from "../files/subagent-execution.ts";
import type { ReadToolDetails } from "../tools/read.ts";
import { hasSuccessfulShellExit, readShellExecution, shellExecutionSucceeded, shellFailureCategory } from "../tools/shell-execution.ts";
import { isHostPermissionMode, type SessionPermissionMode } from "../permission-mode.ts";
import { BoardRejection, POST_BYTES } from "./protocol.ts";
import { commandsSchema, verificationSchema, type CheckCommand, type VerificationSpec } from "./verification-schema.ts";

export interface VerificationRequest extends VerificationSpec {
	readonly workerId: string;
	readonly scopeId: string;
	readonly taskId: string;
	readonly targetEpoch: number;
	readonly taskRevision: number;
}
export type VerificationStart = (verificationId: string, request: VerificationRequest) => void;
export interface CheckObservation {
	index: number;
	exitCode: number | null;
	signal: string | null;
	status: "exited" | "blocked" | "unknown" | "cancelled";
	toolError: boolean;
	successful: boolean;
	sideEffects: "none" | "unknown";
	outputComplete: boolean | "unknown";
	output: string;
	truncated: boolean;
}
export interface VerificationResult {
	requestId: string;
	scopeId: string;
	taskId: string;
	verificationId?: string;
	previousRequestId?: string;
	/** Host execution observations only. A failing command does not identify a product defect. */
	failureKind?: string;
	mixed?: Readonly<{ failureId: string; successId: string }>;
	executor: "coordinator";
	workerId: string;
	targetEpoch: number;
	startEpoch: number;
	endEpoch: number;
	inputDigest: string | null;
	endDigest: string | null;
	checks: CheckObservation[];
	diagnostic?: string;
	status: "unverified" | "stale" | "blocked" | "failed" | "rejected";
}
export type VerificationChannel = Pick<SubagentExecution, "execute" | "dispose"> & Partial<Pick<SubagentExecution, "matchesSandboxReply">>;
export type OpenVerification = (request: VerificationRequest, assertCurrent: () => void, signal: AbortSignal) => Promise<VerificationChannel>;

// The schemas never depend on the current team. Avoid compiling on startup or once per verification.
let requestSchema: ReturnType<typeof Compile<typeof verificationSchema>> | undefined;
let commandListSchema: ReturnType<typeof Compile<typeof commandsSchema>> | undefined;

const traversal = /(^|[\\/])\.\.([\\/]|$)/;
const drive = /^[A-Za-z]:/;
function relative(value: string): boolean {
	return !isAbsolute(value) && !win32.isAbsolute(value) && !drive.test(value) && !traversal.test(value);
}

export function requestFor(spec: unknown, workerId: string, scopeId: string, targetEpoch: number, mode?: SessionPermissionMode,
	taskId = scopeId, taskRevision = 0, defaultSourceId?: number): VerificationRequest {
	if (!(requestSchema ??= Compile(verificationSchema)).Check(spec) || !spec.requestId.trim() || spec.requestId.includes("\0") ||
		Buffer.byteLength(JSON.stringify(spec)) > POST_BYTES) throw Error("Invalid or oversized verification request");
	const commands: CheckCommand[] = [];
	for (const { tool, cwd, command } of spec.commands) {
		if (!cwd.trim() || cwd.includes("\0") || !relative(cwd)) throw new BoardRejection("verification_cwd");
		if (!command.trim() || command.includes("\0")) throw Error("Missing verification command");
		commands.push(Object.freeze({ tool, cwd, command }));
	}
	const inputs = [...spec.inputs];
	// Keep the spelling for approval and both digest passes. Only the parent read can grant access.
	const host = mode !== undefined && isHostPermissionMode(mode);
	for (const path of inputs) {
		if (!path.trim() || path.includes("\0") || !host && !relative(path)) throw new BoardRejection("verification_input");
	}
	Object.freeze(inputs); Object.freeze(commands);
	const dependsOn = spec.dependsOn && [...spec.dependsOn];
	if (dependsOn) Object.freeze(dependsOn);
	const request: VerificationRequest = { requestId: spec.requestId, workerId, scopeId, taskId, taskRevision, targetEpoch,
		commands, inputs, expectedCheck: spec.expectedCheck, purpose: spec.purpose };
	const sourceId = spec.sourceId ?? defaultSourceId;
	if (sourceId !== undefined) request.sourceId = sourceId;
	if (dependsOn) request.dependsOn = dependsOn;
	return Object.freeze(request);
}

function sameCommands(left: CheckCommand[], right: CheckCommand[]): boolean {
	for (let i = 0; i < left.length; i++) {
		const a = left[i], b = right[i];
		if (a.cwd !== b.cwd || a.command !== b.command || a.tool !== b.tool) return false;
	}
	return true;
}

// A retry always refers to the original task and epoch. Never rebind it to a new assignment.
export function sameVerification(a: VerificationRequest, b: VerificationRequest): boolean {
	return a.requestId === b.requestId && a.workerId === b.workerId && a.scopeId === b.scopeId &&
		a.purpose === b.purpose && sameMethod(a, b);
}

export function sameMethod(a: VerificationRequest, b: VerificationRequest): boolean {
	if (a.expectedCheck !== b.expectedCheck || a.sourceId !== b.sourceId ||
		a.dependsOn?.length !== b.dependsOn?.length ||
		a.inputs.length !== b.inputs.length || a.commands.length !== b.commands.length) return false;
	for (let i = 0; i < a.inputs.length; i++) if (a.inputs[i] !== b.inputs[i]) return false;
	if (a.dependsOn) for (let i = 0; i < a.dependsOn.length; i++) if (a.dependsOn[i] !== b.dependsOn![i]) return false;
	return sameCommands(a.commands, b.commands);
}

export function matchCommands(request: VerificationRequest, commands: unknown): void {
	if (!(commandListSchema ??= Compile(commandsSchema)).Check(commands) || commands.length !== request.commands.length)
		throw Error("Review the exact verification commands first");
	if (!sameCommands(request.commands, commands)) throw Error("Verification commands changed");
}

const sha256 = /^[a-f0-9]{64}$/;
export const staleVerification = "Workspace changed. Inspect read(requestId). Do not rerun checks solely to refresh an epoch. Only a new verification path needs a new requestId.";
export const previousTask = "This request belongs to an earlier task. Do not apply its results to the current task or replay the commands.";

function denial(message: string) {
	if (message.startsWith("[APPROVAL_REQUIRED]")) return "approval_required";
	if (message.startsWith("[POLICY_BLOCKED]") || message.startsWith("[AUTO_REVIEW_DENIED]")) return "policy_denied";
	return undefined;
}

// Hash only through the authorized tool. Custom readers must provide a complete text view.
async function digest(channel: VerificationChannel, paths: readonly string[], check: () => void,
	observation: VerificationResult, stage: "before" | "after"): Promise<string | null> {
	const hash = createHash("sha256");
	for (const path of paths) {
		check();
		let result;
		try { result = await channel.execute("read", { path }); }
		catch {
			check();
			observation.failureKind ??= "input_unavailable";
			observation.diagnostic = `Input read failed ${stage} checks: ${JSON.stringify(path)}.`;
			return null;
		}
		check();
		const details = result.details as ReadToolDetails | undefined;
		const native = details?.verificationDigest;
		let issue: string | undefined;
		if (result.isError) {
			const first = result.content[0];
			const message = first?.type === "text" ? first.text : "";
			const denied = denial(message);
			if (denied) observation.failureKind ??= denied;
			if (denied === "approval_required") issue = "read needs approval";
			else if (denied === "policy_denied") issue = "read denied by parent policy";
			else issue = "read failed";
		}
		else if (details?.truncation?.truncated || details?.window?.cursor || details?.preview) issue = "incomplete read";
		else if (details?.window?.binary) issue = "requires a complete binary fingerprint";
		else if (native === "unsupported") issue = "requires a supported regular file";
		else if (native === "changed") issue = "input changed during read";
		else if (native !== undefined && (typeof native !== "string" || !sha256.test(native))) issue = "invalid fingerprint";
		if (issue) {
			observation.failureKind ??= native === "changed" ? "inputs_changed" : "input_unavailable";
			observation.diagnostic = `Input ${issue} ${stage} checks: ${JSON.stringify(path)}.`;
			return null;
		}
		hash.update(path).update("\0");
		if (native !== undefined) {
			hash.update(native).update("\0");
			continue;
		}
		let observed = false;
		for (const block of result.content) {
			if (block.type !== "text" || block.text.includes("\0")) { observed = false; break; }
			// Editable reads append a new opaque snapshot handle on each call.
			if ("readBoundary" in block && block.readBoundary === "metadata") continue;
			observed = true;
			hash.update(block.text).update("\0");
		}
		if (!observed) {
			observation.failureKind ??= "input_unavailable";
			observation.diagnostic = `Missing or non-text input ${stage} checks: ${JSON.stringify(path)}.`;
			return null;
		}
	}
	return hash.digest("hex");
}

export function observation(request: VerificationRequest, epoch: number): VerificationResult {
	const result: VerificationResult = { requestId: request.requestId, executor: "coordinator", workerId: request.workerId, scopeId: request.scopeId, taskId: request.taskId,
		targetEpoch: request.targetEpoch, startEpoch: epoch, endEpoch: epoch, inputDigest: null, endDigest: null,
		status: request.targetEpoch === epoch ? "blocked" : "stale", checks: [] };
	if (result.status === "stale") result.diagnostic = staleVerification;
	return result;
}

export async function runChecks(request: VerificationRequest, result: VerificationResult, channel: VerificationChannel,
	check: () => void, markDirty: (tool: CheckCommand["tool"], command: string) => void, signal: AbortSignal,
	recordStart?: VerificationStart): Promise<void> {
	result.inputDigest = await digest(channel, request.inputs, check, result, "before");
	if (!result.inputDigest) return;
	let complete = true, failed = false;
	for (let i = 0; i < request.commands.length; i++) {
		check();
		// One admission record covers this exclusive batch, including a crash between commands.
		if (i === 0 && recordStart) {
			try { recordStart(result.verificationId!, request); }
			catch {
				result.status = "blocked";
				result.failureKind = "history_unavailable";
				result.diagnostic = "Verification could not record its start. Check session storage and concurrent writers, then reload before a new request.";
				return;
			}
			check();
		}
		const { tool, command, cwd } = request.commands[i];
		const entry: CheckObservation = { index: i, exitCode: null, signal: null, status: "unknown",
			toolError: true, successful: false, sideEffects: "unknown", outputComplete: "unknown", output: "", truncated: false };
		result.checks.push(entry);
		markDirty(tool, command);
		// The verified parent profile already defaults to the workspace root. Explicit cwd is
		// unsupported with shell prefixes. Never fall back to that root for a subdirectory.
		const directory = normalize(cwd);
		const reply = await channel.execute(tool, directory === "." || directory === "." + sep ? { command } : { command, cwd });
		const facts = readShellExecution(reply.details);
		entry.signal = facts?.signal ?? null;
		entry.toolError = reply.isError;
		if (facts) entry.sideEffects = facts.sideEffects;
		entry.outputComplete = facts?.output.complete ?? "unknown";
		if (facts?.output.tailTruncated || entry.outputComplete === false) entry.truncated = true;
		if (facts?.executionStatus === "exited" && facts.started === true && facts.exitCode !== null) {
			entry.status = "exited";
			entry.exitCode = facts.exitCode;
		} else if (signal.aborted || facts?.termination === "cancelled") entry.status = "cancelled";
		else if (facts?.started === false || !facts && reply.executionStatus === "not_executed") {
			entry.status = "blocked";
			entry.sideEffects = "none";
		}
		const limit = Math.floor(POST_BYTES / 8 / request.commands.length);
		for (const block of reply.content) {
			if (block.type !== "text") { entry.truncated = true; continue; }
			const remaining = limit - entry.output.length;
			if (block.text.length > remaining) entry.truncated = true;
			entry.output += block.text.slice(0, remaining);
		}
		if ((reply.details as { truncation?: { truncated?: boolean } })?.truncation?.truncated) entry.truncated = true;
		const native = channel.matchesSandboxReply?.(reply);
		if (!facts || reply.isError || facts.output.cleanup === "failed" || (native === undefined
			? !shellExecutionSucceeded(facts)
			: !native || facts.producer !== "agent" || !hasSuccessfulShellExit(facts))) {
			// A printed error or a missing receipt does not establish either an exit or its cause.
			const trusted = facts && (native === undefined ? facts.producer === "local-shell" : native && facts.producer === "agent");
			if (entry.status === "blocked") {
				const first = reply.content[0];
				result.failureKind = (first?.type === "text" && denial(first.text)) ||
					(facts?.executionStatus === "start_failed" ? "start_failed" : "not_executed");
			} else if (entry.status === "cancelled") result.failureKind = "cancelled";
			else if (!facts || !trusted) result.failureKind = "execution_unknown";
			else if (facts.output.cleanup === "failed") result.failureKind = "cleanup_failed";
			else if (facts.observationError !== undefined) result.failureKind = "observation_failed";
			else {
				result.failureKind = shellFailureCategory(facts);
				if (result.failureKind === "command_failed") {
					if (entry.status !== "exited" || !facts.cwd) result.failureKind = "execution_unknown";
					else if (facts.output.log === "failed") result.failureKind = "output_log_failed";
					else if (facts.output.complete !== true) result.failureKind = "output_incomplete";
					else failed = true;
				}
			}
			complete = false;
			break;
		}
		entry.successful = true;
	}
	result.endDigest = await digest(channel, request.inputs, check, result, "after");
	if (result.endDigest && result.endDigest !== result.inputDigest) {
		result.status = "stale";
		result.failureKind = "inputs_changed";
		result.diagnostic = "Input content changed. " + staleVerification;
	}
	else if (failed) result.status = "failed";
	else if (complete && result.endDigest) result.status = "unverified";
	else if (!result.diagnostic) {
		const last = result.checks.at(-1)!;
		result.diagnostic = `Command ${last.index + 1}: ${last.status}, output complete=${last.outputComplete}. Inspect recorded execution before any new request.`;
	}
}
