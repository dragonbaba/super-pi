import { createHash } from "node:crypto";
import type { Check } from "./board.ts";
import { BOARD_RECORDS, type Counterexample, type Post } from "./protocol.ts";
import { excerpt } from "./reports.ts";

interface Attempt {
	id: string;
	authorId: string;
	reviewerId: string;
	epoch: number;
	text: string;
	evidence: string;
	checkId?: string;
	counterexample?: Readonly<Counterexample>;
	result?: string;
}

export interface RepairDecision {
	reason: "repeated" | "unconfirmed";
	author: string;
	prior: Readonly<Attempt>;
	proposal: string;
	evidence: string;
	checkId?: string;
}

// Text identifies exact duplicates only. It cannot establish progress on an open recheck.
export function repairKey(authorId: string, post: Post, check?: Check): string {
	const hash = createHash("sha256").update(authorId).update("\0");
	const example = post.counterexample;
	if (example) {
		hash.update("case\0").update(example.input).update("\0").update(example.expected).update("\0").update(example.actual);
	} else if (check) {
		// Hash only the observed candidate and executed prefix. Request IDs, output prose and epochs are volatile.
		const result = check.result!;
		hash.update("check\0").update(result.inputDigest!);
		for (const step of result.checks) {
			const command = check.request.commands[step.index];
			hash.update("\0").update(command.tool).update("\0").update(command.cwd).update("\0")
				.update(command.command).update("\0").update(String(step.exitCode));
		}
	} else hash.update("text\0").update(post.evidence!.trim());
	return hash.digest("hex");
}

/** One task. The pair index points into the same bounded history, never to a worker, report or check. */
export class RepairHistory {
	readonly #seen = new Map<string, Attempt>();
	readonly #latest = new Map<string, Attempt>();
	#current?: Attempt;

	decision(key: string, sender: string, target: string, author: string, post: Post): RepairDecision | undefined {
		const repeated = this.#seen.get(key);
		const latest = this.#latest.get(sender + "/" + target);
		if (repeated && !latest) throw Error("Repeated evidence. Escalate to coordinator.");
		const prior = repeated ?? (!post.counterexample && !post.checkId ? latest : undefined);
		if (!prior) return;
		if (prior.result === undefined) throw Error("Repeated evidence. Escalate to coordinator.");
		return Object.freeze({ reason: repeated ? "repeated" : "unconfirmed", author, prior,
			proposal: excerpt(post.text, 192), evidence: excerpt(post.evidence!, 192), checkId: post.checkId });
	}

	accepted(key: string, sender: string, target: string, id: string, epoch: number, post: Post): void {
		if (this.#seen.size >= BOARD_RECORDS) {
			const oldest = this.#seen.keys().next().value!;
			const item = this.#seen.get(oldest)!;
			const pair = item.reviewerId + "/" + item.authorId;
			if (this.#latest.get(pair) === item) this.#latest.delete(pair);
			this.#seen.delete(oldest);
		}
		const example = post.counterexample;
		this.#current = { id, authorId: target, reviewerId: sender, epoch, text: excerpt(post.text, 192),
			evidence: excerpt(post.evidence!, 192), checkId: post.checkId, counterexample: example && Object.freeze({
				input: excerpt(example.input, 192), expected: excerpt(example.expected, 192), actual: excerpt(example.actual, 192),
			}) };
		this.#seen.set(key, this.#current);
	}

	rechecked(id: string, text: string): void {
		const item = this.#current;
		if (!item || item.id !== id) return;
		this.#current = undefined;
		item.result = excerpt(text, 192);
		Object.freeze(item);
		this.#latest.set(item.reviewerId + "/" + item.authorId, item);
	}

	redirect(sender: string, target: string): void {
		this.#latest.delete(sender + "/" + target);
	}
}
