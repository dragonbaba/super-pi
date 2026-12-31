import { createHash } from "node:crypto";
import { BOARD_RECORDS } from "./protocol.ts";
import { excerpt } from "./reports.ts";
import { sameMethod, type VerificationRequest, type VerificationResult } from "./verification.ts";
import type { FailureCause } from "./verification-schema.ts";

export interface Attribution {
	readonly cause: FailureCause;
	readonly evidence: string;
}

interface Sample {
	requestId: string;
	verificationId: string;
	epoch: number;
}
interface Failure extends Sample {
	index: number;
	exitCode: number;
	sideEffects: "none" | "unknown";
	output: string;
	truncated: boolean;
}
export interface RetestHistory {
	inputDigest: string;
	failure: Failure;
	success?: Sample;
	attribution?: Attribution;
	/** A later diagnosis also applies when citing this exact method and candidate for repair. */
	repairConflict?: Readonly<{ requestId: string; attribution: Attribution }>;
}

// Compare observed runs, never require a stable workspace on the strength of a digest alone.
// Explicit sources keep their own identity. Unlinked checks follow the last replacement or withdrawal.
export function comparisonKey(request: VerificationRequest, result: VerificationResult, lastChange: number,
	previous?: { request: VerificationRequest; comparisonKey?: string }): string | undefined {
	if (!result.verificationId || !result.inputDigest || result.inputDigest !== result.endDigest ||
		(result.status !== "unverified" && !(result.status === "failed" && result.failureKind === "command_failed"))) return;
	// The board looks up the prior successful receipt by this exact input digest.
	if (previous?.comparisonKey && previous.request.taskId === request.taskId &&
		previous.request.taskRevision === request.taskRevision && sameMethod(previous.request, request)) return previous.comparisonKey;
	// Only expectedCheck can contain NUL. Length-frame it and count the variable sections.
	const hash = createHash("sha256").update(request.taskId).update("\0").update(result.inputDigest)
		.update(request.sourceId === undefined ? "revision/" + lastChange : "source/" + request.sourceId)
		.update("/" + request.expectedCheck.length + "/" + request.commands.length + "/" + request.inputs.length + "/")
		.update(request.expectedCheck, "utf16le");
	for (const command of request.commands) {
		hash.update(command.tool).update("\0").update(command.cwd, "utf16le").update("\0", "utf16le")
			.update(command.command, "utf16le").update("\0", "utf16le");
	}
	for (const path of request.inputs) hash.update(path, "utf16le").update("\0", "utf16le");
	if (request.dependsOn) for (const id of request.dependsOn) hash.update(id, "utf16le").update("\0", "utf16le");
	return hash.digest("hex");
}

/** Task-local summaries only. A long stream of clean checks cannot evict counterexamples. */
export class VerificationHistory {
	readonly #successes = new Map<string, Sample>();
	readonly #failures = new Map<string, RetestHistory>();
	readonly #anchors = new Map<string, RetestHistory>();
	readonly #mixed = new Set<string>();
	#omitted = 0;

	// Prepare the wire references before serialization. Commit only after the board admits the reply.
	link(key: string, result: VerificationResult): void {
		const history = this.#failures.get(key);
		const success = history?.success ?? this.#successes.get(key);
		const failureId = history?.failure.requestId ?? (result.status === "failed" ? result.requestId : undefined);
		const successId = success?.requestId ?? (result.status === "unverified" ? result.requestId : undefined);
		if (failureId && successId) result.mixed = Object.freeze({ failureId, successId });
	}

	record(key: string, result: VerificationResult): void {
		const history = this.#failures.get(key);
		if (history?.success || history && result.status === "failed") return;
		if (result.status === "unverified") {
			if (this.#successes.has(key)) return;
			const sample = Object.freeze({ requestId: result.requestId, verificationId: result.verificationId!, epoch: result.endEpoch });
			if (history) {
				history.success = sample;
				this.#anchors.set(result.requestId, history);
				this.#mixed.add(history.failure.requestId);
			} else {
				if (this.#successes.size >= BOARD_RECORDS) this.#successes.delete(this.#successes.keys().next().value!);
				this.#successes.set(key, sample);
			}
			return;
		}
		if (this.#failures.size >= BOARD_RECORDS) {
			const oldest = this.#failures.keys().next().value!;
			const prior = this.#failures.get(oldest)!;
			this.#anchors.delete(prior.failure.requestId);
			if (prior.success) this.#anchors.delete(prior.success.requestId);
			this.#mixed.delete(prior.failure.requestId);
			this.#failures.delete(oldest);
			this.#omitted++;
		}
		const step = result.checks.at(-1)!;
		// Detach even a short slice from the tool's potentially large backing string.
		const snippet = excerpt(step.output, 192);
		const output = snippet === step.output ? Buffer.from(snippet, "utf16le").toString("utf16le") : snippet;
		const failure = Object.freeze({ requestId: result.requestId, verificationId: result.verificationId!, epoch: result.endEpoch,
			index: step.index, exitCode: step.exitCode!, sideEffects: step.sideEffects,
			output, truncated: step.truncated || output !== step.output });
		const success = this.#successes.get(key);
		const entry = { inputDigest: result.inputDigest!, failure, success };
		if (success) {
			this.#successes.delete(key);
			this.#anchors.set(success.requestId, entry);
			this.#mixed.add(result.requestId);
		}
		this.#failures.set(key, entry);
		this.#anchors.set(result.requestId, entry);
	}

	mixed(key: string | undefined): boolean { return !!key && !!this.#failures.get(key)?.success; }
	blocksRepair(key: string): boolean {
		const entry = this.#failures.get(key);
		return !!entry?.success || !!entry?.repairConflict || !!entry?.attribution && entry.attribution.cause !== "implementation";
	}
	read(key: string | undefined): Readonly<RetestHistory> | undefined {
		const entry = key && this.#failures.get(key);
		return entry ? { ...entry } : undefined;
	}
	archived(id: string) {
		const entry = this.#anchors.get(id);
		return entry && { state: "expired", requestId: id, history: { ...entry } };
	}
	attribute(id: string, key: string | undefined, attribution: Attribution): void {
		const entry = key ? this.#failures.get(key) : this.#anchors.get(id);
		if (!entry) return;
		if (entry.failure.requestId === id) entry.attribution = attribution;
		else if (attribution.cause !== "implementation") entry.repairConflict ??= Object.freeze({ requestId: id, attribution });
	}
	summary() {
		if (!this.#failures.size) return;
		return { failingChecks: this.#failures.size, mixedChecks: this.#mixed.size,
			failureId: this.#failures.values().next().value!.failure.requestId,
			mixedFailureId: this.#mixed.values().next().value, omittedChecks: this.#omitted || undefined };
	}
}
