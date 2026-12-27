import { createHash } from "node:crypto";
import { isAbsolute, normalize, sep, win32 } from "node:path";
import { Value } from "typebox/value";
import type { SubagentExecution } from "../files/subagent-execution.ts";
import type { ReadToolDetails } from "../tools/read.ts";
import { hasSuccessfulShellExit, readShellExecution, shellExecutionSucceeded } from "../tools/shell-execution.ts";
import { POST_BYTES } from "./protocol.ts";
import { commandsSchema, verificationSchema, type CheckCommand, type VerificationSpec } from "./verification-schema.ts";

export interface VerificationRequest extends VerificationSpec {
	readonly workerId: string;
	readonly scopeId: string;
	readonly targetEpoch: number;
}
export interface CheckObservation {
	index: number;
	exitCode: number | null;
	signal: string | null;
	status: "exited" | "blocked" | "unknown" | "cancelled";
	toolError: boolean;
	outputComplete: boolean | "unknown";
	output: string;
	truncated: boolean;
}
export interface VerificationResult {
	requestId: string;
	scopeId: string;
	executor: "coordinator";
	workerId: string;
	targetEpoch: number;
	startEpoch: number;
	endEpoch: number;
	inputDigest: string | null;
	endDigest: string | null;
	checks: CheckObservation[];
	status: "unverified" | "stale" | "blocked" | "failed" | "rejected";
}
export type VerificationChannel = Pick<SubagentExecution, "execute" | "dispose"> & Partial<Pick<SubagentExecution, "matchesSandboxReply">>;
export type OpenVerification = (request: VerificationRequest, assertCurrent: () => void, signal: AbortSignal) => Promise<VerificationChannel>;

const traversal = /(^|[\\/])\.\.([\\/]|$)/;
const drive = /^[A-Za-z]:/;
function relative(value: string) {
	if (!value.trim() || value.includes("\0") || isAbsolute(value) || win32.isAbsolute(value) || drive.test(value) || traversal.test(value))
		throw Error("Verification needs workspace-relative paths");
}

export function requestFor(spec: unknown, workerId: string, scopeId: string, targetEpoch: number): VerificationRequest {
	if (!Value.Check(verificationSchema, spec) || !spec.requestId.trim() || spec.requestId.includes("\0") ||
		Buffer.byteLength(JSON.stringify(spec)) > POST_BYTES) throw Error("Invalid or oversized verification request");
	const commands: CheckCommand[] = [];
	for (const { tool, cwd, command } of spec.commands) {
		relative(cwd);
		if (!command.trim() || command.includes("\0")) throw Error("Missing verification command");
		commands.push(Object.freeze({ tool, cwd, command }));
	}
	const inputs = [...spec.inputs];
	for (const path of inputs) relative(path);
	Object.freeze(inputs); Object.freeze(commands);
	return Object.freeze({ requestId: spec.requestId, workerId, scopeId, targetEpoch, commands, inputs,
		expectedCheck: spec.expectedCheck, purpose: spec.purpose });
}

export function matchCommands(request: VerificationRequest, commands: unknown): void {
	if (!Value.Check(commandsSchema, commands) || commands.length !== request.commands.length)
		throw Error("Review the exact verification commands first");
	for (let i = 0; i < commands.length; i++) {
		const next = commands[i], original = request.commands[i];
		if (next.cwd !== original.cwd || next.command !== original.command || next.tool !== original.tool)
			throw Error("Verification commands changed");
	}
}

// Compare only the authorized text view. No direct filesystem reads or claim of a stable snapshot.
async function digest(channel: VerificationChannel, paths: readonly string[], check: () => void): Promise<string | null> {
	const hash = createHash("sha256");
	for (const path of paths) {
		check();
		const result = await channel.execute("read", { path });
		check();
		const details = result.details as ReadToolDetails | undefined;
		if (result.isError || details?.truncation?.truncated || details?.window?.cursor || details?.window?.binary) return null;
		hash.update(path).update("\0");
		let observed = false;
		for (const block of result.content) {
			if (block.type !== "text") return null;
			// Editable reads append a new opaque snapshot handle on each call.
			if ("readBoundary" in block && block.readBoundary === "metadata") continue;
			observed = true;
			hash.update(block.text).update("\0");
		}
		if (!observed) return null;
	}
	return hash.digest("hex");
}

export function observation(request: VerificationRequest, epoch: number): VerificationResult {
	return { requestId: request.requestId, executor: "coordinator", workerId: request.workerId, scopeId: request.scopeId,
		targetEpoch: request.targetEpoch, startEpoch: epoch, endEpoch: epoch, inputDigest: null, endDigest: null,
		status: request.targetEpoch === epoch ? "blocked" : "stale", checks: [] };
}

export async function runChecks(request: VerificationRequest, result: VerificationResult, channel: VerificationChannel,
	check: () => void, markDirty: (tool: CheckCommand["tool"], command: string) => void, signal: AbortSignal): Promise<void> {
	result.inputDigest = await digest(channel, request.inputs, check);
	if (!result.inputDigest) return;
	let complete = true;
	for (let i = 0; i < request.commands.length; i++) {
		const { tool, command, cwd } = request.commands[i];
		const entry: CheckObservation = { index: i, exitCode: null, signal: null, status: "unknown",
			toolError: true, outputComplete: "unknown", output: "", truncated: false };
		result.checks.push(entry);
		check();
		markDirty(tool, command);
		// The verified parent profile already defaults to the workspace root. Explicit cwd is
		// unsupported with shell prefixes. Never fall back to that root for a subdirectory.
		const directory = normalize(cwd);
		const reply = await channel.execute(tool, directory === "." || directory === "." + sep ? { command } : { command, cwd });
		const facts = readShellExecution(reply.details);
		entry.signal = facts?.signal ?? null;
		entry.toolError = reply.isError;
		entry.outputComplete = facts?.output.complete ?? "unknown";
		if (facts?.output.tailTruncated || entry.outputComplete === false) entry.truncated = true;
		if (facts?.executionStatus === "exited" && facts.started === true && facts.exitCode !== null) {
			entry.status = "exited";
			entry.exitCode = facts.exitCode;
		} else if (signal.aborted || facts?.termination === "cancelled") entry.status = "cancelled";
		else if (facts?.started === false || reply.executionStatus === "not_executed") entry.status = "blocked";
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
			complete = false;
			break;
		}
	}
	result.endDigest = await digest(channel, request.inputs, check);
	if (result.endDigest && result.endDigest !== result.inputDigest) result.status = "stale";
	else if (result.checks.some(entry => entry.status === "exited" && entry.exitCode !== 0)) result.status = "failed";
	else if (complete && result.endDigest) result.status = "unverified";
}
