import { createHash } from "node:crypto";
import type { Check } from "./board.ts";
import type { VerificationResult } from "./verification.ts";

/** Only computed when binding evidence or explicitly reading a verification. */
export function verificationIdentity(item: Check) {
	// Bound to the immutable request. Evicted together with the board receipt.
	if (item.identity) return item.identity;
	const request = item.request;
	// One derived check per expectation within a task. A changed method has its own version.
	// Validated commands and paths exclude NUL. Hash the exact strings in order, without copying the request.
	const identity = createHash("sha256").update(request.taskId).update("\0");
	if (request.sourceId) identity.update(String(request.sourceId)).update("\0");
	const criterionId = identity.update(request.expectedCheck, "utf16le").digest("hex");
	const version = createHash("sha256").update(criterionId)
		.update(String(request.commands.length)).update("/").update(String(request.inputs.length)).update("/");
	if (request.dependsOn) {
		version.update("dependencies/");
		for (const id of request.dependsOn) version.update(id, "utf16le").update("\0", "utf16le");
	}
	for (const command of request.commands) {
		version.update(command.tool, "utf16le").update("\0", "utf16le").update(command.cwd, "utf16le")
			.update("\0", "utf16le").update(command.command, "utf16le").update("\0", "utf16le");
	}
	for (const path of request.inputs) version.update(path, "utf16le").update("\0", "utf16le");
	version.update(request.purpose, "utf16le");
	return item.identity = { criterionId, criterionVersion: version.digest("hex") };
}

export function verificationEvidence(item: Check, recorded: VerificationResult,
	current: VerificationResult, taskId: string, issue?: string) {
	const request = item.request;
	const commands = [];
	for (let i = 0; i < request.commands.length; i++) {
		const check = recorded.checks[i];
		commands.push(!check ? "not_run" : check.successful ? "exit_zero" :
			check.status === "exited" && check.exitCode !== 0 ? "exit_nonzero" :
			check.status === "blocked" || check.status === "cancelled" ? check.status : "unconfirmed");
	}
	const reason = request.taskId !== taskId ? "task_changed" :
		recorded.endDigest !== null && recorded.inputDigest !== recorded.endDigest ? "inputs_changed" :
		issue ? issue : current.status === "stale" ? "workspace_changed" :
		recorded.status === "unverified" ? "stability_unproven" : recorded.status;
	return {
		...verificationIdentity(item),
		// A fingerprint of only the declared inputs, scoped by the task. It never attests a stable snapshot.
		candidateId: recorded.inputDigest === null ? null : request.taskId + "/" + recorded.inputDigest,
		recordedStatus: recorded.status, recordedDiagnostic: recorded.diagnostic, commands,
		applicability: reason, stable: false,
	};
}
