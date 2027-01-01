import { join } from "node:path";
import { ToolResultError, toolResultFromError, type AgentToolResult } from "@super-pi/agent-core";
import { getConfigDir } from "../../config.ts";
import { readShellExecution } from "../tools/shell-execution.ts";
import type { BackgroundShellExecution, BackgroundShellLaunch, ForegroundShellLaunch, ShellFamilyOwner, ShellForegroundControl } from "../tools/shell-background.ts";
import type { BashToolDetails } from "../tools/bash.ts";
import type { ExtensionContext } from "../extensions/types.ts";
import type { ShellOrigin } from "../swarm/wake.ts";
import type { TaskHost } from "./managed-tasks.ts";
import { registerManagedTasks, configureTaskHistory, formatManagedTask, sendShellCompletion, SHELL_TASK_RESULT_EVENT, type ManagedTaskRegistration } from "./managed-tasks.ts";
import { loadSubagentLimits, HARD_MAX_CONCURRENT, HARD_MAX_TASKS } from "./limits.ts";
import { SubagentScheduler, type TaskReservation } from "./scheduler.ts";
import { SubagentTasks, type ManagedSubagentTask } from "./tasks.ts";
// Compatibility with the legacy authority owner until its consumers are migrated.
const SESSION_PERMISSION_EVENT = "session-permission:state-v1";
import { ForegroundTask } from "./foreground.ts";

interface ForegroundShell {
	owner: ForegroundTask<AgentToolResult<BashToolDetails | undefined>>;
	control: ShellForegroundControl;
	assertCurrent(): void;
}

export const BACKGROUND_SHELL_LIMITS_PATH = join(getConfigDir(), "background-shell-limits.json");
export const BACKGROUND_SHELL_OWNER_EVENT = "super-pi:native-shell-task-owner";
const UNCONFIRMED_FAMILY = "[SHELL_CLEANUP_UNCONFIRMED] Swarm shell cleanup failed. Inspect prior effects.";

/** Old extension hosts adopt the native session owner; standalone hosts retain compatibility. */
export function getBackgroundShellTasks(pi: TaskHost): BackgroundShellTasks {
	const request: { owner?: BackgroundShellTasks } = {};
	pi.events.emit(BACKGROUND_SHELL_OWNER_EVENT, request);
	return request.owner ?? new BackgroundShellTasks(pi);
}

function retainedShellText(text: string, details: BashToolDetails | undefined): string {
	const facts = readShellExecution(details);
	const status = facts ? `Shell: ${facts.executionStatus}; exit=${facts.exitCode ?? "unknown"}; termination=${facts.termination}.` : "Shell completion could not be observed; inspect before retrying.";
	if (text.length <= 11_000) return `${status}\n\n${text}`;
	let start = text.length - 10_000;
	if (text.charCodeAt(start) >= 0xDC00 && text.charCodeAt(start) <= 0xDFFF) start++;
	const end = text.charCodeAt(499) >= 0xD800 && text.charCodeAt(499) <= 0xDBFF ? 499 : 500;
	return `${status}\n\n${text.slice(0, end)}\n[output truncated; retained head and tail]\n${text.slice(start)}`;
}

/** Owns only commands admitted through final authorization; no raw-output observer. */
export class BackgroundShellTasks {
	readonly limits = { maxTasks: 64, ...loadSubagentLimits(BACKGROUND_SHELL_LIMITS_PATH, "Background shell") };
	readonly scheduler = new SubagentScheduler(this.limits, "Background shell");
	readonly tasks = new SubagentTasks(this.limits.maxTasks, "Background shell");
	private readonly results = new WeakMap<ManagedSubagentTask, BashToolDetails>();
	private readonly pending = new Set<Promise<void>>();
	private readonly foreground = new Map<string, ForegroundShell>();
	private authority = new AbortController();
	private sessionGeneration = 0;
	private changingSession = 0;
	private closed = false;
	private cleanupBlocked = false;
	private processCleanupFailure: string | undefined;
	private disposal: Promise<void> | undefined;
	private readonly removePermissionListener: () => void;
	private readonly taskRegistration: ManagedTaskRegistration;
	private readonly pi: TaskHost;
	/** Capture once at invocation admission; revocation aborts the captured signal. */
	get authoritySignal(): AbortSignal { return this.authority.signal; }

	private readonly executionBoundary: { assertCurrent(): void } | undefined;
	constructor(pi: TaskHost, executionBoundary?: { assertCurrent(): void }) {
		this.pi = pi;
		this.executionBoundary = executionBoundary;
		const guidance = `Background shell limits: ${this.limits.maxConcurrent} running concurrently, ${this.limits.maxTasks} admitted commands including queued work; hard ceilings ${HARD_MAX_CONCURRENT}/${HARD_MAX_TASKS}. Config: ${BACKGROUND_SHELL_LIMITS_PATH}; reload after editing. Separate from subagent quotas. Use background: true with explicit cwd in bash/powershell; ordinary shell inspection and authorization still apply. Default runtime 1800s, maximum 7200s; queue time excluded. Read status with tasks; wait for terminal facts before reporting success. Retain the latest ${this.limits.maxTasks} completed records, at most 12000 characters each, with no durable output logs. Avoid overlapping edits/builds and use only independently useful concurrency.`;
		this.taskRegistration = registerManagedTasks(pi, "shell", { tasks: this.tasks,
			guidance: guidance + " Eligible top-level foreground local commands (not nested Codemode; explicit cwd and timeout up to 7200s) share these slots in TUI/RPC. List their IDs with /tasks; /tasks background <id> transfers without restarting or extending the timeout.",
			list: this.list, details: this.details, background: this.background });
		this.removePermissionListener = pi.events.on(SESSION_PERMISSION_EVENT, this.beginSession);
		pi.on("session_start", async (_event, ctx) => { await this.beginSession(); configureTaskHistory(this.tasks, "shell", ctx); });
		pi.on("session_before_tree", this.beginSession);
		pi.on("session_tree", this.beginSession);
		pi.on("session_shutdown", this.dispose);
	}

	private readonly details = (task: ManagedSubagentTask): BashToolDetails | undefined => this.results.get(task);
	private readonly list = (): string => {
		let text = `${this.scheduler.active}/${this.limits.maxConcurrent} running · ${this.scheduler.outstanding}/${this.limits.maxTasks} active/queued · ${this.scheduler.queued} queued`;
		for (const task of this.tasks.values()) text += `\n${formatManagedTask(task)}${this.foreground.has(task.id) ? " · foreground shell" : ""}`;
		return text;
	};
	private readonly revoke = (): void => {
		this.authority.abort(new Error("Background shell permission changed; submit a new authorized request."));
		this.tasks.cancelAll();
		this.authority = new AbortController();
	};
	private readonly beginSession = async (): Promise<void> => {
		this.sessionGeneration++;
		this.changingSession++;
		this.revoke();
		try { await Promise.allSettled(this.pending); }
		finally {
			this.changingSession--;
			this.tasks.onBackgroundChange?.();
		}
	};
	/** Native boundary lifecycle only; the existing scheduler and pending operations retain ownership. */
	readonly revokeExecution = (): void => this.revoke();
	readonly drainExecution = async (): Promise<void> => {
		await this.beginSession();
		if (this.cleanupBlocked) throw new Error(this.processCleanupFailure ?? "Background shell cleanup failed; execution remains paused.");
	};

	assertAvailable(ctx: ExtensionContext, toolName?: string): void {
		this.executionBoundary?.assertCurrent();
		if (this.closed) throw new Error("Background shell session is closed.");
		if (this.changingSession) throw new Error("Background shell session is changing; wait for previous tasks to stop.");
		configureTaskHistory(this.tasks, "shell", ctx);
		this.tasks.assertHistoryAvailable();
		if (this.cleanupBlocked) throw new Error("Background shell cleanup failed; inspect the reported process/log diagnostics and reload after resolving it.");
		if (ctx.mode !== "tui" && ctx.mode !== "rpc") throw new Error("Background commands require a live TUI or RPC session; use foreground execution here.");
		if (!this.taskRegistration.controlsAvailable(ctx, toolName)) throw new Error("Background commands require the built-in tasks management tool and a shell tool declaring managed background support; enable tasks, remove conflicting tasks registrations or the replacement shell tool, or use foreground execution.");
	}

	canManageForeground(ctx: ExtensionContext, toolName?: string): boolean {
		if (this.closed || this.changingSession || this.cleanupBlocked || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return false;
		// Unavailable management must not block ordinary foreground execution.
		try {
			this.assertAvailable(ctx, toolName);
			return true;
		}
		catch { return false; }
	}

	private readonly background = (task: ManagedSubagentTask, ctx: ExtensionContext): void => {
		this.assertAvailable(ctx);
		const entry = this.foreground.get(task.id);
		if (!entry || entry.owner.background || task.state !== "running" || entry.control.completing) {
			throw new Error("Only a running foreground shell can transfer; queued, finishing, cancelled and background commands cannot.");
		}
		task.controller?.signal.throwIfAborted();
		entry.assertCurrent();
		entry.owner.detach({ content: [{ type: "text", text: "Shell transferred to background without restarting: " + task.id + ". Original timeout remains in effect; completion will be notified. Use tasks to inspect or cancel it." }],
			details: { backgroundTask: { id: task.id, state: "running", kind: "shell" } } });
		entry.control.background = true;
		entry.control.stopUpdates?.();
		entry.control.stopUpdates = undefined;
		this.foreground.delete(task.id);
		this.tasks.markBackground(task);
	};

	createForegroundLaunch(name: string, callId: string, command: string, cwd: string, ctx: ExtensionContext, assertCurrent: () => void, assertTransfer: () => void = assertCurrent): ForegroundShellLaunch {
		return (execute, signal, publish, release) => {
			signal?.throwIfAborted(); assertCurrent(); this.assertAvailable(ctx, name);
			const reservation = this.scheduler.reserve([{ canonicalCwd: cwd, allowMutation: false }]);
			let task: ManagedSubagentTask;
			try { task = this.tasks.create(name, cwd, ctx.sessionManager?.getLeafId()); }
			catch (error) { reservation.release(); throw error; }
			const owner = new ForegroundTask<AgentToolResult<BashToolDetails | undefined>>(signal, publish);
			const waiting = owner.takeWait();
			const entry: ForegroundShell = { owner, control: { background: false, completing: false, stopUpdates: undefined }, assertCurrent: assertTransfer };
			this.foreground.set(task.id, entry);
			const operation = this.run(task, reservation, this.authority.signal,
				(taskSignal) => execute(taskSignal, owner.publish, entry.control), release, assertCurrent, callId,
				{ command, cwd, background: true }, ctx.cwd, this.sessionGeneration, entry);
			signal = undefined; publish = undefined;
			this.pending.add(operation);
			void operation.then(() => { this.pending.delete(operation); this.foreground.delete(task.id); },
				(error) => { this.pending.delete(operation); this.foreground.delete(task.id); owner.fail(error); });
			return waiting;
		};
	}

	createLaunch(name: string, callId: string, command: string, cwd: string, ctx: ExtensionContext, assertCurrent: () => void): BackgroundShellLaunch {
		return (execute, signal, release, family) => {
			signal?.throwIfAborted(); assertCurrent(); this.assertAvailable(ctx, name);
			family?.workspace?.assertCurrent();
			// Slot admission only; normal permission checks own filesystem authority.
			const reservation = this.scheduler.reserve([{ canonicalCwd: cwd, allowMutation: false }]);
			let task: ManagedSubagentTask;
			try { task = this.tasks.create(name, cwd, ctx.sessionManager?.getLeafId(), true); }
			catch (error) { reservation.release(); throw error; }
			const input = { command, cwd, background: true as const };
			const authority = this.authority.signal;
			const origin = family?.workspace?.swarm?.beginShell(authority);
			const operation = this.run(task, reservation, authority, execute, release, assertCurrent, callId, input, ctx.cwd, this.sessionGeneration, undefined, family, origin);
			this.pending.add(operation);
			const settled = () => {
				this.pending.delete(operation);
				if (origin) origin.gate.endShell(origin);
			};
			void operation.then(settled, settled);
			return { content: [{ type: "text", text: `Background command accepted: ${task.id}. Acceptance is not completion. Continue independent work; use tasks status/wait/cancel with this ID.` }], details: { backgroundTask: { id: task.id, state: "queued", kind: "shell" } } };
		};
	}

	private async run(task: ManagedSubagentTask, reservation: TaskReservation, authority: AbortSignal, execute: BackgroundShellExecution, release: () => void,
		assertCurrent: () => void, callId: string, input: { command: string; cwd: string; background: true }, sessionCwd: string, generation: number, foreground?: ForegroundShell, family?: ShellFamilyOwner, origin?: ShellOrigin): Promise<void> {
		const workspace = family?.workspace;
		const lifetime = foreground?.owner.signal ?? workspace?.signal;
		const signal = AbortSignal.any(lifetime ? [authority, task.controller!.signal, lifetime] : [authority, task.controller!.signal]);
		let failed = false, text = "";
		let details: BashToolDetails | undefined;
		let foregroundResult: AgentToolResult<BashToolDetails | undefined> | undefined, foregroundError: unknown;
		try {
			const result = await this.scheduler.run(signal, async () => {
				const access = workspace?.acquire(signal);
				const unlock = access instanceof Promise ? await access : access;
				try {
					signal.throwIfAborted();
					workspace?.assertCurrent();
					assertCurrent(); this.tasks.start(task);
					const result = await execute(signal);
					if (family?.unconfirmed) throw new ToolResultError(UNCONFIRMED_FAMILY, result);
					this.checkCleanup(result.details, task);
					return result;
				} catch (error) {
					this.checkCleanup(toolResultFromError(error)?.details as BashToolDetails | undefined, task, family?.unconfirmed);
					throw error;
				} finally {
					// Retire the team before a waiter can inherit an unsafe workspace.
					try { if (family?.unconfirmed) workspace?.cleanupFailed(); }
					finally { unlock?.(); }
				}
			});
			details = result.details;
			if (foreground) foregroundResult = result;
			for (const item of result.content) if (item.type === "text") text += item.text;
		} catch (error) {
			failed = true;
			foregroundError = error;
			const result = toolResultFromError(error);
			details = result?.details as BashToolDetails | undefined;
			text = error instanceof Error ? error.message : String(error);
		} finally { try { release(); } finally { reservation.release(); } }
		// Revocation caused by this command's cleanup failure must not mask the failure as cancellation.
		if (signal.aborted && !family?.unconfirmed) task.controller?.abort();
		this.tasks.finish(task, retainedShellText(text, details), failed, readShellExecution(details), origin?.gate.shellExpiry);
		// Keep numeric truncation facts without retaining a second 50 KiB text tail.
		details = { ...details, truncation: details?.truncation ? { ...details.truncation, content: "" } : undefined,
			backgroundTask: { id: task.id, state: task.state as "completed" | "failed" | "cancelled", kind: "shell" } };
		this.results.set(task, details);
		if (foreground) {
			foreground.control.completing = true; foreground.control.stopUpdates = undefined;
			if (failed) foreground.owner.fail(foregroundError); else foreground.owner.complete(foregroundResult!);
			if (!foreground.owner.background) return;
		}
		if (this.closed || generation !== this.sessionGeneration) return;
		this.pi.events.emit(SHELL_TASK_RESULT_EVENT, { toolName: task.agent, toolCallId: callId, input, cwd: sessionCwd, details, isError: failed || signal.aborted });
		if (authority.aborted || workspace?.signal.aborted) return;
		try {
			sendShellCompletion(this.pi, task, callId, origin);
		} catch { /* Session replacement can invalidate delivery after process cleanup. */ }
	}

	readonly dispose = (): Promise<void> => this.disposal ??= this.close();
	private checkCleanup(details: BashToolDetails | undefined, failedTask: ManagedSubagentTask, unconfirmedFamily = false): void {
		const facts = readShellExecution(details);
		// The native owner also reports unconfirmed cleanup without a Windows diagnostic.
		const processFailure = facts?.observationError?.startsWith("Process-tree cleanup failed:") ? facts.observationError
			: facts?.secondaryObservationError?.startsWith("Process-tree cleanup failed:") ? facts.secondaryObservationError
			: unconfirmedFamily ? UNCONFIRMED_FAMILY : undefined;
		if (facts?.output.cleanup !== "failed" && !processFailure) return;
		this.processCleanupFailure ??= processFailure;
		this.cleanupBlocked = true;
		// Latch before scheduler.run releases its slot and drains the next waiter.
		this.scheduler.dispose();
		for (const task of this.tasks.values()) if (task !== failedTask) this.tasks.cancel(task.id);
	}
	private async close(): Promise<void> {
		this.closed = true;
		this.removePermissionListener(); this.taskRegistration.unregister();
		this.authority.abort(new Error("Background shell session closed.")); this.tasks.cancelAll(); this.scheduler.dispose();
		await Promise.allSettled(this.pending);
		this.pending.clear(); this.foreground.clear(); this.tasks.dispose();
		if (this.processCleanupFailure) throw new Error(this.processCleanupFailure);
	}
}
