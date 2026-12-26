import { NestedToolDispatch, type AgentTool, type AgentToolCall, type NestedToolResultMessage } from "@super-pi/agent-core";
import { Value } from "typebox/value";
import { CodemodeController } from "../codemode.ts";
import { CODEMODE_NAME, CODEMODE_PARAMETERS } from "../codemode-constants.ts";
import type { SubagentExecution, WorkspaceEndpoint } from "../files/subagent-execution.ts";
import type { WorkerGrant } from "./host.ts";

const script = {
	name: CODEMODE_NAME, label: "Codemode", parameters: CODEMODE_PARAMETERS,
	description: "Run JavaScript in code. Call visible workspace tools with await tools.NAME(args), inspect result.content and result.details, then text(value) or return a concise answer. Group independent calls with batch(). Use callTool(name,args,{allowFailure:true}) for expected failures. Use describeTools([name]) for schemas. Each script starts fresh. store(key,value) and load(key) last only while this worker is resident. Call board tools directly.",
};

function residentStore(): void { /* Never write a worker's private data to the coordinator's store. */ }
function dispatchOnly(): never { throw Error("Use the delegated workspace dispatcher"); }

/** A resident owns its own lazy VM and store. One script may group native host
 * reads through the same revocable parent endpoint as a direct call. */
export class SwarmWorkspace implements WorkspaceEndpoint {
	private readonly owner: SubagentExecution;
	private readonly grant: WorkerGrant;
	readonly descriptors;
	get profile() { return this.owner.profile; }
	get failureReason() { return this.owner.failureReason; }
	private readonly tools: AgentTool[] = [];
	private scripts?: CodemodeController;
	private running?: AbortController;
	private childSignal?: AbortSignal;
	private pending?: Promise<NestedToolResultMessage>;
	private sequence = 0;
	private closed = false;
	constructor(owner: SubagentExecution, grant: WorkerGrant) {
		this.owner = owner;
		this.grant = grant;
		this.descriptors = [...owner.descriptors, script];
	}
	private readonly getTools = () => this.tools;
	private readonly cancelChild = () => this.owner.cancelRequest();
	private readonly invoke = (call: AgentToolCall, tool: AgentTool | undefined, signal: AbortSignal) => {
		signal.throwIfAborted();
		if (!tool) throw Error("Tool is outside the delegated profile: " + call.name);
		// One signal per dispatch. Settling a sibling must not detach cancellation for the others.
		if (!this.childSignal) {
			this.childSignal = signal;
			signal.addEventListener("abort", this.cancelChild, { once: true });
		}
		return this.owner.execute(call.name, call.arguments, call.review, signal);
	};
	execute(name: string, input: unknown): Promise<NestedToolResultMessage> {
		if (this.closed || this.running) throw Error("Worker workspace is closed or busy");
		if (name !== CODEMODE_NAME) return this.owner.execute(name, input);
		this.grant.assertCurrent();
		if (!Value.Check(CODEMODE_PARAMETERS, input)) throw Error("Expected JavaScript source in code");
		return this.pending = this.run(input.code);
	}
	private async run(code: string): Promise<NestedToolResultMessage> {
		if (!this.scripts) {
			for (const descriptor of this.owner.descriptors) {
				const executionPath = this.owner.concurrentReadPath(descriptor.name);
				this.tools.push({ ...descriptor, executionPath, executionMode: executionPath ? "parallel" : "sequential", execute: dispatchOnly });
			}
			this.scripts = new CodemodeController(residentStore);
			this.scripts.setTools(this.tools);
		}
		const controller = this.scripts;
		const id = this.grant.workerId + ":script:" + ++this.sequence;
		const running = this.running = new AbortController();
		const signal = AbortSignal.any([running.signal, this.grant.signal]);
		const dispatch = new NestedToolDispatch(id, this.getTools, this.invoke, signal);
		try {
			const result = await controller.execute(code, dispatch, signal);
			controller.finalizeStore(id, result.isError || signal.aborted);
			return { ...result, role: "toolResult", toolCallId: id, toolName: CODEMODE_NAME, timestamp: Date.now() };
		} finally {
			await dispatch.close();
			this.childSignal?.removeEventListener("abort", this.cancelChild);
			this.childSignal = undefined;
			controller.clearReadEvidence();
			this.running = undefined;
			this.pending = undefined;
		}
	}
	cancelRequest(): void {
		if (this.running) this.running.abort();
		else this.owner.cancelRequest();
	}
	async dispose(): Promise<void> {
		this.closed = true;
		this.cancelRequest();
		const pending = this.pending;
		try { await this.owner.dispose(); }
		finally {
			try { await pending; }
			finally {
				this.descriptors.length = this.tools.length = 0;
				await this.scripts?.close();
				this.scripts = undefined;
			}
		}
	}
}
