import { registerManagedTasks, configureTaskHistory, formatManagedTask, sendTaskCompletion, formatTaskCheckpoint, type RecordSubagentUsage, type UsageRecord } from "../managed-tasks.ts";
/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: one agent/task assignment
 *   - Parallel: independent assignments in tasks
 *   - Chain: dependent assignments in chain; task may contain {previous}
 * Each assignment requires scope, deliverable and stopCondition.
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { capStderrTail, StderrTail } from "./stderr-tail.ts";
import type { Readable } from "node:stream";
import type { AgentToolResult } from "@super-pi/agent-core";
import type { Message } from "@super-pi/ai";
import { standardReasoning, StringEnum } from "@super-pi/ai";
import { getSupportedThinkingLevels } from "@super-pi/ai/compat";
import {
	VERSION,
	borrowResultInputs,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	withFileMutationQueue,
} from "@super-pi/coding-agent";
import { Text, RELEASE_COMPONENT_RENDER_CACHE } from "@super-pi/tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import { assertProjectAgentAccess, buildChildEnvironment, canonicalWorkspace } from "./child-security.ts";
import { assertBackgroundWorkspace, consumeDelegatedTaskPolicies, type DelegatedTaskPolicy } from "./delegation.ts";
import { BACKGROUND_SUBAGENT_GUIDANCE, DELEGATION_GUIDANCE, describeSubagentLimits, loadSubagentLimits, SUBAGENT_LIMITS_PATH, type SubagentLimits } from "./limits.ts";
import { SubagentScheduler } from "./scheduler.ts";
import { SubagentTasks, WORKER_REFRESH_MS, type ManagedSubagentTask } from "./tasks.ts";
import { ForegroundTask } from "./foreground.ts";
import { CHECKPOINT_PLANNING, type TaskCheckpoint } from "./checkpoints.ts";
import { SubagentControl } from "./control.ts";
import { parentExecutionTool, SubagentExecutionServer, type SubagentExecution } from "@super-pi/coding-agent/internal/files/subagent-execution";
import { assignmentProperties, assertAssignments, formatAssignment, CHILD_RESPONSIBILITIES, MAX_TASK_CHARS } from "./assignments.ts";
import { SESSION_PERMISSION_EVENT } from "../resource-lifecycle-guard/permission-contract.ts";
import {
	formatModelAssignments,
	loadModelAssignments,
	parseModelAssignmentCommand,
	saveModelAssignments,
	type SubagentThinkingLevel,
} from "./model-assignments.ts";
import {
	GENERIC_RUNTIME_PATTERN,
	SUPPORTED_SP_VERSION_PATTERN,
	TRUNCATED_SUFFIX_PATTERN,
	UNSAFE_FILE_NAME_PATTERN,
} from "./regex.ts";

const PER_TASK_OUTPUT_CAP = 50 * 1024;
const MAX_STDERR_BYTES = 32 * 1024;
const MAX_JSON_LINE_BYTES = 8 * 1024 * 1024;
const MAX_JSON_TRANSPORT_BYTES = 128 * 1024 * 1024;
const MAX_JSON_TRANSPORT_EVENTS = 500_000;
const MAX_RETAINED_JSON_EVENTS = 100_000;
const MAX_MESSAGES = 3;
const MAX_MESSAGE_BYTES = 32 * 1024;
const MAX_RETAINED_TEXT_BYTES = 24 * 1024;
const MAX_PREVIOUS_CHARS = 50 * 1024;
const DEFAULT_AGENT_TOOLS = Object.freeze(["read", "grep", "find", "ls"] as const);
const BUILTIN_AGENT_TOOLS = new Set(["read", "write", "edit", "copy", "delete", "move", "file_batch", "file_result", "ast_search", "grep", "find", "ls", "bash", "powershell"]);
const MUTATING_AGENT_TOOLS = new Set(["write", "edit", "copy", "delete", "move", "file_batch", "bash", "powershell"]);
const CHILD_GUARD_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "child-guard.ts");

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

export function formatElapsedMs(elapsedMs: number): string {
	const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
	if (minutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

function formatAgentUsage(usage: UsageStats): string {
	let text = `${usage.turns} turn${usage.turns === 1 ? "" : "s"} ↑${formatTokens(usage.input)} ↓${formatTokens(usage.output)}`;
	if (usage.cacheRead) text += ` R${formatTokens(usage.cacheRead)}`;
	if (usage.cacheWrite) text += ` W${formatTokens(usage.cacheWrite)}`;
	text += ` $${usage.cost.toFixed(4)}`;
	if (usage.contextTokens > 0) text += ` ctx:${formatTokens(usage.contextTokens)}`;
	return text;
}

export function countTextLines(value: string): number {
	let count = 1;
	for (let offset = value.indexOf("\n"); offset >= 0; offset = value.indexOf("\n", offset + 1)) count++;
	return count;
}

export interface ResolvedSubagentExecution {
	provider: string;
	model: string;
	thinkingLevel?: SubagentThinkingLevel;
	authEnv: Readonly<Record<string, string | undefined>>;
}

export function appendSubagentModelArgs(args: string[], execution: ResolvedSubagentExecution | undefined): void {
	if (!execution) return;
	args.push("--provider", execution.provider, "--model", execution.model);
	if (execution.thinkingLevel) args.push("--thinking", execution.thinkingLevel);
}

const INHERIT_ROUTE_LABEL = "继承父会话（清除当前分配）";
const INHERIT_THINKING_LABEL = "继承父会话思考等级";

export type InteractiveModelAssignment =
	| { action: "clear"; agent: string }
	| { action: "set"; agent: string; assignment: { provider: string; model: string; thinkingLevel?: SubagentThinkingLevel } };

export async function promptSubagentModelAssignment(
	ctx: ExtensionCommandContext,
	agents: readonly AgentConfig[],
	assignments: ReadonlyMap<string, { provider: string; model: string; thinkingLevel?: SubagentThinkingLevel }>,
): Promise<InteractiveModelAssignment | undefined> {
	const roleByLabel = new Map<string, string>();
	const sortedAgents = agents.slice();
	sortedAgents.sort((left, right) => left.name.localeCompare(right.name));
	for (const agent of sortedAgents) {
		const current = assignments.get(agent.name);
		const route = current
			? `${current.provider}/${current.model}${current.thinkingLevel ? ` thinking:${current.thinkingLevel}` : ""}`
			: "继承父会话";
		roleByLabel.set(`${agent.name} — ${route}`, agent.name);
	}
	if (roleByLabel.size === 0) {
		ctx.ui.notify("No subagent roles are available in the current scope.", "warning");
		return undefined;
	}
	const roleLabel = await ctx.ui.select("选择子代理角色", [...roleByLabel.keys()]);
	const agent = roleLabel ? roleByLabel.get(roleLabel) : undefined;
	if (!agent) return undefined;

	const models = ctx.modelRegistry.getAvailable();
	const providerSet = new Set<string>();
	for (const model of models) providerSet.add(model.provider);
	const providerOptions = [INHERIT_ROUTE_LABEL];
	const providers = Array.from(providerSet);
	providers.sort();
	for (const provider of providers) providerOptions.push(provider);
	const provider = await ctx.ui.select("选择模型供应商", providerOptions);
	if (!provider) return undefined;
	if (provider === INHERIT_ROUTE_LABEL) return { action: "clear", agent };

	const modelByLabel = new Map<string, (typeof models)[number]>();
	const providerModels: (typeof models)[number][] = [];
	for (const model of models) if (model.provider === provider) providerModels.push(model);
	providerModels.sort((left, right) => left.id.localeCompare(right.id));
	for (const model of providerModels) {
		const label = model.name && model.name !== model.id ? `${model.id} — ${model.name}` : model.id;
		modelByLabel.set(label, model);
	}
	const modelLabel = await ctx.ui.select("选择工作模型", [...modelByLabel.keys()]);
	const model = modelLabel ? modelByLabel.get(modelLabel) : undefined;
	if (!model) return undefined;

	const supportedLevels = getSupportedThinkingLevels(model) as SubagentThinkingLevel[];
	const thinkingOptions = [INHERIT_THINKING_LABEL];
	for (const level of supportedLevels) thinkingOptions.push(level);
	const thinking = await ctx.ui.select("选择思考等级", thinkingOptions);
	if (!thinking) return undefined;
	return {
		action: "set",
		agent,
		assignment: {
			provider: model.provider,
			model: model.id,
			...(thinking === INHERIT_THINKING_LABEL ? {} : { thinkingLevel: thinking as SubagentThinkingLevel }),
		},
	};
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

const EMPTY_USAGE: UsageStats = Object.freeze({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	cost: 0,
	contextTokens: 0,
	turns: 0,
});
// Shared only by waiting/terminal placeholders. Active runs always own a mutable array.
const EMPTY_MESSAGES = Object.freeze([]) as unknown as Message[];

export interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	startedAt?: number;
	completedAt?: number;
	stopReason?: string;
	errorMessage?: string;
	handoff?: string;
	step?: number;
	recentTool?: string;
}

export interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
	backgroundCount?: number;
}

/** Owned snapshots only at start/finish boundaries; no prompts or child messages enter progress. */
export function snapshotSubagentDetails(mode: SubagentDetails["mode"], agentScope: AgentScope, projectAgentsDir: string | null, results: SingleResult[]): SubagentDetails {
	const snapshots: SingleResult[] = new Array(results.length);
	for (let i = 0; i < results.length; i++) {
		const result = results[i];
		snapshots[i] = {
			agent: result.agent, agentSource: result.agentSource, task: "", stderr: "", messages: EMPTY_MESSAGES,
			exitCode: result.exitCode, usage: { ...result.usage }, model: result.model, startedAt: result.startedAt,
			completedAt: result.completedAt, step: result.step, stopReason: result.stopReason,
			errorMessage: result.errorMessage ? "Subagent failed" : undefined,
			handoff: result.handoff ? "Checkpoint handoff" : undefined,
			recentTool: result.recentTool,
		};
	}
	return { mode, agentScope, projectAgentsDir, results: snapshots };
}

interface ResultStateCounts {
	waiting: number;
	running: number;
	succeeded: number;
	failed: number;
}

interface SubagentRenderState {
	latestDetails?: SubagentDetails;
	counts?: ResultStateCounts;
	live?: NativeSubagentProgress;
	// Final error receipts have no details. Keep their bounded facts for this history component's lifetime.
	finalErrorDetails?: SubagentDetails;
}

/** Compact native UI facts, allocated once per admitted foreground batch, never a child transcript. */
export class NativeSubagentProgress {
	readonly details: SubagentDetails;
	closed = false;
	constructor(names: readonly string[], mode: SubagentDetails["mode"], agentScope: AgentScope, projectAgentsDir: string | null) {
		const results: SingleResult[] = new Array(names.length);
		for (let i = 0; i < names.length; i++) results[i] = {
			agent: names[i], agentSource: "unknown", task: "", messages: EMPTY_MESSAGES, stderr: "", exitCode: -1,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			model: undefined, startedAt: undefined, completedAt: undefined, stopReason: undefined, errorMessage: undefined,
			handoff: undefined, step: mode === "chain" ? i + 1 : undefined, recentTool: undefined,
		};
		this.details = { mode, agentScope, projectAgentsDir, results };
	}
	close(): void { this.closed = true; }
}

/** Completed-message boundary: mutate fixed primitive slots; no snapshot, callback or event allocation. */
function copyNativeProgress(target: SingleResult, source: SingleResult): void {
	target.agentSource = source.agentSource; target.exitCode = source.exitCode; target.model = source.model;
	target.startedAt = source.startedAt; target.completedAt = source.completedAt; target.stopReason = source.stopReason;
	target.errorMessage = source.errorMessage ? "Subagent failed" : undefined; target.handoff = source.handoff ? "Checkpoint handoff" : undefined;
	target.recentTool = source.recentTool;
	const to = target.usage, from = source.usage;
	to.input = from.input; to.output = from.output; to.cacheRead = from.cacheRead; to.cacheWrite = from.cacheWrite;
	to.cost = from.cost; to.contextTokens = from.contextTokens; to.turns = from.turns;
}

interface SubagentTheme {
	fg: (color: any, text: string) => string;
	bold: (text: string) => string;
}

class SubagentStatusText extends Text {
	private details: SubagentDetails | undefined;
	private counts: ResultStateCounts | undefined;
	private theme: SubagentTheme | undefined;
	private renderedText = "";
	private renderedBucket = -1;
	private dirty = true;
	private timer: ReturnType<typeof setInterval> | undefined;
	private invalidateView: (() => void) | undefined;
	private live: NativeSubagentProgress | undefined;
	private renderState: SubagentRenderState | undefined;
	private timerRefreshes = 0;
	private readonly tick = (): void => {
		if (!this.details) return;
		if (this.live?.closed) this.stopTimer();
		this.dirty = true; this.timerRefreshes++; this.invalidateView?.();
	};

	setStatus(details: SubagentDetails, counts: ResultStateCounts, theme: SubagentTheme, partial: boolean,
		invalidateView: (() => void) | undefined, state: SubagentRenderState, live?: NativeSubagentProgress): void {
		this.renderState = state;
		this.details = details;
		this.counts = counts;
		this.theme = theme;
		const running = partial && counts.running > 0 && !live?.closed;
		this.invalidateView = running ? invalidateView : undefined;
		this.live = running ? live : undefined;
		if (running && invalidateView) {
			if (!this.timer) this.timer = setInterval(this.tick, WORKER_REFRESH_MS);
		} else this.stopTimer();
		this.dirty = true;
		this.refreshStatus();
	}

	override setText(text: string, owner?: SubagentRenderState): void {
		this.stopTimer(); this.invalidateView = undefined; this.live = undefined;
		if (this.renderState && this.renderState !== owner) {
			this.renderState.live = undefined;
			this.renderState.latestDetails = undefined;
		}
		this.renderState = owner;
		this.details = undefined;
		this.counts = undefined;
		this.theme = undefined;
		this.renderedText = text;
		this.renderedBucket = -1;
		this.dirty = false;
		super.setText(text);
	}

	private refreshStatus(): void {
		const details = this.details;
		const counts = this.counts;
		const theme = this.theme;
		if (!details || !counts || !theme) return;
		const now = Date.now();
		const bucket = Math.floor(now / WORKER_REFRESH_MS);
		if (!this.dirty && (counts.running === 0 || bucket === this.renderedBucket)) return;
		this.dirty = false;
		this.renderedBucket = bucket;
		let text = theme.fg(
			counts.failed > 0 ? "error" : counts.running > 0 ? "warning" : counts.waiting > 0 ? "muted" : "success",
			`${counts.succeeded}/${details.results.length} completed`,
		);
		if (counts.running > 0) text += theme.fg("warning", ` · ${counts.running} working`);
		if (counts.waiting > 0) text += theme.fg("muted", ` · ${counts.waiting} waiting`);
		if (counts.failed > 0) text += theme.fg("error", ` · ${counts.failed} failed`);
		for (const result of details.results) text += `\n\n${renderAgentStatus(result, theme, now)}`;
		if (text === this.renderedText) return;
		this.renderedText = text;
		super.setText(text);
	}

	override render(width: number): string[] {
		this.refreshStatus();
		return super.render(width);
	}
	private stopTimer(): void { if (this.timer) { clearInterval(this.timer); this.timer = undefined; } }
	[RELEASE_COMPONENT_RENDER_CACHE](): void { this.setText(""); }
	/** Explicit diagnostics only, never called by a frame or completed-message hook. */
	getLifecycleCounts() { return { timers: this.timer ? 1 : 0, timerRefreshes: this.timerRefreshes, liveOwners: this.live ? 1 : 0,
		rows: this.details?.results.length ?? 0, textChars: this.renderedText.length, invalidators: this.invalidateView ? 1 : 0 }; }
}

function prefixEnd(value: string, maxBytes: number): number {
	let low = 0;
	let high = Math.min(value.length, maxBytes);
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maxBytes) low = middle;
		else high = middle - 1;
	}
	if (low > 0 && low < value.length && value.charCodeAt(low - 1) >= 0xD800 && value.charCodeAt(low - 1) <= 0xDBFF && value.charCodeAt(low) >= 0xDC00 && value.charCodeAt(low) <= 0xDFFF) low--;
	return low;
}

function capText(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	return `${value.slice(0, prefixEnd(value, maxBytes))}\n[truncated]`;
}

function capTextHeadTail(value: string, maxBytes: number): string {
	const totalBytes = Buffer.byteLength(value, "utf8");
	if (totalBytes <= maxBytes) return value;
	const sideBudget = Math.max(1, Math.floor((maxBytes - 256) / 2));
	const head = capText(value, sideBudget).replace(TRUNCATED_SUFFIX_PATTERN, "");
	let low = Math.max(0, value.length - sideBudget);
	let high = value.length;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if (Buffer.byteLength(value.slice(middle), "utf8") <= sideBudget) high = middle;
		else low = middle + 1;
	}
	if (low > 0 && low < value.length && value.charCodeAt(low) >= 0xDC00 && value.charCodeAt(low) <= 0xDFFF && value.charCodeAt(low - 1) >= 0xD800 && value.charCodeAt(low - 1) <= 0xDBFF) low++;
	const tail = value.slice(low);
	const omittedBytes = Math.max(0, totalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"));
	return `${head}\n[truncated: ${omittedBytes} UTF-8 bytes omitted; head and tail retained]\n${tail}`;
}

function boundedTextContent(content: unknown): Array<{ type: "text"; text: string }> {
	if (!Array.isArray(content)) return [];
	let remaining = MAX_RETAINED_TEXT_BYTES;
	const retained: Array<{ type: "text"; text: string }> = [];
	for (const part of content) {
		if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "text") continue;
		const text = (part as { text?: unknown }).text;
		if (typeof text !== "string" || remaining <= 0) continue;
		const bounded = capTextHeadTail(text, remaining);
		retained.push({ type: "text", text: bounded });
		remaining -= Buffer.byteLength(bounded, "utf8");
	}
	return retained;
}

export function jsonEventLimitReason(eventBytes: number, retainedEventCount: number): string | undefined {
	if (eventBytes > MAX_JSON_LINE_BYTES) return "Subagent JSON event exceeded 8 MiB.";
	if (retainedEventCount > MAX_RETAINED_JSON_EVENTS) return "Subagent emitted too many retained completion events.";
	return undefined;
}

export function jsonTransportLimitReason(totalBytes: number, eventCount: number): string | undefined {
	if (totalBytes > MAX_JSON_TRANSPORT_BYTES || eventCount > MAX_JSON_TRANSPORT_EVENTS) {
		return "Subagent JSON transport exceeded its bounded budget.";
	}
	return undefined;
}

export function boundedMessage(message: Message, encodedBytes?: number): Message {
	// Preserve useful final text structurally. Whole-JSON slicing can make valid
	// messages unparsable and used to replace successful reports with no content.
	let rawBytes = encodedBytes;
	if (rawBytes === undefined) {
		try { rawBytes = Buffer.byteLength(JSON.stringify(message), "utf8"); }
		catch { return { role: "assistant", content: [{ type: "text", text: "[invalid child message: not JSON-serializable]" }], timestamp: Date.now() } as Message; }
	}
	// Child events were just parsed from JSON and are not mutated after retention;
	// retaining the original avoids a second full parse and object graph allocation.
	if (rawBytes <= MAX_MESSAGE_BYTES) return message;

	const record = message as unknown as Record<string, unknown>;
	const content = Array.isArray(record.content) ? record.content : [];
	if (record.role === "assistant") {
		const retained: Array<Record<string, unknown>> = [];
		let remainingTextBytes = MAX_RETAINED_TEXT_BYTES;
		const contentLimit = Math.min(content.length, 32);
		for (let index = 0; index < contentLimit; index++) {
			const part = content[index];
			if (!part || typeof part !== "object") continue;
			const item = part as Record<string, unknown>;
			if (item.type === "text" && typeof item.text === "string" && remainingTextBytes > 0) {
				const text = capTextHeadTail(item.text, remainingTextBytes);
				retained.push({ type: "text", text });
				remainingTextBytes -= Buffer.byteLength(text, "utf8");
			} else if (item.type === "toolCall" && typeof item.name === "string") {
				const retainedCall: Record<string, unknown> = {
					type: "toolCall",
					name: capText(item.name, 256),
					arguments: { truncated: true, reason: "oversized child message" },
				};
				if (typeof item.id === "string") retainedCall.id = capText(item.id, 256);
				retained.push(retainedCall);
			}
		}
		retained.push({
			type: "text",
			text: `[child message reduced from ${rawBytes} UTF-8 bytes; final text retained, large traces/details removed]`,
		});
		return {
			role: "assistant",
			content: retained,
			timestamp: typeof record.timestamp === "number" ? record.timestamp : undefined,
			api: typeof record.api === "string" ? capText(record.api, 256) : undefined,
			provider: typeof record.provider === "string" ? capText(record.provider, 256) : undefined,
			model: typeof record.model === "string" ? capText(record.model, 256) : undefined,
			stopReason: typeof record.stopReason === "string" ? capText(record.stopReason, 256) : undefined,
			errorMessage: typeof record.errorMessage === "string" ? capText(record.errorMessage, 4096) : undefined,
			usage: boundedUsage(record.usage),
		} as unknown as Message;
	}

	const retainedText = boundedTextContent(content);
	return {
		role: record.role,
		content: retainedText.length > 0 ? retainedText : [{ type: "text", text: "[large child event reduced; no text content]" }],
		toolCallId: typeof record.toolCallId === "string" ? capText(record.toolCallId, 256) : undefined,
		toolName: typeof record.toolName === "string" ? capText(record.toolName, 256) : undefined,
		isError: typeof record.isError === "boolean" ? record.isError : undefined,
		timestamp: typeof record.timestamp === "number" ? record.timestamp : undefined,
		details: { truncated: true, originalBytes: rawBytes },
	} as Message;
}

function finiteUsage(value: unknown): number { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0; }
function boundedUsage(value: unknown): unknown {
	if (!value || typeof value !== "object") return undefined;
	const usage = value as Record<string, unknown>;
	const cost = usage.cost && typeof usage.cost === "object" ? usage.cost as Record<string, unknown> : undefined;
	return { input: finiteUsage(usage.input), output: finiteUsage(usage.output), cacheRead: finiteUsage(usage.cacheRead), cacheWrite: finiteUsage(usage.cacheWrite), totalTokens: finiteUsage(usage.totalTokens),
		cost: { input: finiteUsage(cost?.input), output: finiteUsage(cost?.output), cacheRead: finiteUsage(cost?.cacheRead), cacheWrite: finiteUsage(cost?.cacheWrite), total: finiteUsage(cost?.total) } };
}

function appendBoundedMessage(messages: Message[], message: Message, encodedBytes: number): Message {
	const bounded = boundedMessage(message, encodedBytes);
	messages.push(bounded);
	if (messages.length > MAX_MESSAGES) messages.shift();
	return bounded;
}

export function effectiveTools(agent: AgentConfig, allowMutation: boolean, mode?: SubagentExecution["profile"]["mode"]): { tools: string[]; allowBash: boolean } {
	const requested = agent.tools ?? DEFAULT_AGENT_TOOLS;
	const sandbox = mode === "read-only" || mode === "sandbox-write";
	const allowBash =
		!sandbox && allowMutation && agent.source === "user" && agent.tools !== undefined && agent.tools.includes("bash");
	const tools: string[] = [];
	for (const tool of requested) {
		if (!BUILTIN_AGENT_TOOLS.has(tool)) continue;
		if (!allowMutation && MUTATING_AGENT_TOOLS.has(tool)) continue;
		if (tool === "bash" && !allowBash) continue;
		if (tool === "powershell" && (!sandbox || agent.source !== "user" || agent.tools === undefined)) continue;
		if (tools.includes(tool)) continue;
		tools.push(tool);
	}
	return { tools, allowBash };
}

function findAgent(agents: readonly AgentConfig[], name: string): AgentConfig | undefined {
	for (const agent of agents) if (agent.name === name) return agent;
	return undefined;
}

export function assertSubagentBatchPreflight(
	agents: readonly AgentConfig[],
	agentNames: readonly string[],
	policies: readonly DelegatedTaskPolicy[],
	parallel: boolean,
): void {
	if (agentNames.length !== policies.length) throw new Error("Subagent preflight task count does not match delegated policies.");
	const writerCwds = new Set<string>();
	for (let index = 0; index < agentNames.length; index++) {
		const name = agentNames[index];
		const policy = policies[index];
		const agent = findAgent(agents, name);
		if (!agent) {
			const available: string[] = [];
			for (const candidate of agents) available.push(`"${candidate.name}"`);
			throw new Error(`Unknown agent role: "${name}". Choose agent from: ${available.join(", ") || "none"}. Put custom labels such as "audit-lsp" in task, not agent; no subagent was started.`);
		}
		if (agent.source === "project" && policy.source !== "primary") {
			throw new Error(`Project-local agent "${name}" cannot use a non-primary workspace. Use the primary project cwd or a user-level agent; no subagent was started.`);
		}
		let canMutate = false;
		for (const tool of effectiveTools(agent, policy.allowMutation, policy.parentExecution?.profile.mode).tools) if (MUTATING_AGENT_TOOLS.has(tool)) { canMutate = true; break; }
		// The parent's grant is a ceiling; read-only role tools do not reserve a writer scope.
		if (policy.sharedParentScope && !canMutate) policy.allowMutation = false;
		if (!parallel || !policy.allowMutation || !canMutate) continue;
		if (writerCwds.has(policy.canonicalCwd)) {
			throw new Error(`Parallel mutation-capable tasks share cwd "${policy.canonicalCwd}". Use chain/sequential execution, isolated workspaces, or set readOnly: true on all overlapping tasks; task text alone does not change capabilities. No subagent was started.`);
		}
		writerCwds.add(policy.canonicalCwd);
	}
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function isFailedResult(result: SingleResult): boolean {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted" || Boolean(result.errorMessage);
}

function getResultOutput(result: SingleResult): string {
	if (isFailedResult(result)) {
		return failureDisplayText(result) ?? "(no output)";
	}
	const output = getFinalOutput(result.messages) || "(no output)";
	return result.handoff ? `${result.handoff}\n\n${output}` : output;
}

export function subagentCleanupError(primary: unknown, ownedPath: string, cleanupError: unknown): Error {
	const cleanupReason = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
	const cleanupMessage = `Failed to remove owned subagent prompt directory "${ownedPath}": ${cleanupReason}. Close handles for this exact directory and retry cleanup.`;
	if (!(primary instanceof Error)) return new Error(primary === undefined ? cleanupMessage : `${String(primary)} ${cleanupMessage}`);
	return new Error(capText(`${primary.message} Cleanup also failed: ${cleanupMessage}`, 4096), { cause: primary });
}

export function failureDisplayText(
	result: Pick<SingleResult, "exitCode" | "stopReason" | "errorMessage" | "stderr" | "messages">,
	maxBytes = 4096,
): string | undefined {
	const failed = result.exitCode !== 0
		|| result.stopReason === "error"
		|| result.stopReason === "aborted"
		|| Boolean(result.errorMessage);
	if (!failed) return undefined;
	const stderr = result.stderr.trim();
	const text = result.errorMessage && stderr ? `${result.errorMessage}\n${stderr}`
		: result.errorMessage || stderr || getFinalOutput(result.messages)
			|| `Subagent exited with code ${result.exitCode} before producing output.`;
	return maxBytes < 256 ? capStderrTail(text, maxBytes) : capTextHeadTail(text, maxBytes);
}

export function expandPreviousPlaceholder(task: string, previousOutput: string): string {
	const placeholder = "{previous}";
	const replacement = capText(previousOutput, MAX_PREVIOUS_CHARS);
	let count = 0;
	let cursor = 0;
	while ((cursor = task.indexOf(placeholder, cursor)) !== -1) {
		count++;
		cursor += placeholder.length;
	}
	const expandedLength = task.length + count * (replacement.length - placeholder.length);
	if (!Number.isSafeInteger(expandedLength) || expandedLength > MAX_TASK_CHARS) {
		throw new Error(`Expanded chain task exceeds ${MAX_TASK_CHARS} characters`);
	}
	return count === 0 ? task : task.replaceAll(placeholder, replacement);
}

function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;
	const truncated = capText(output, PER_TASK_OUTPUT_CAP);
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted.]`;
}

export function formatParallelResultText(results: SingleResult[], externallyAborted = false): string {
	const { succeeded, failed } = resultStateCounts(results);
	if (failed > 0) {
		const failures: string[] = [];
		for (const result of results) {
			if (isFailedResult(result)) failures.push(`${result.agent}: ${capText(getResultOutput(result), 1024)}`);
		}
		if (externallyAborted) throw new Error("Parallel subagent batch was aborted.");
		if (succeeded === 0) throw new Error(capText(`Parallel subagents failed: ${failures.join("; ")}`, 4096));
	}
	const summaries: string[] = [];
	let handoffs = 0;
	for (const result of results) {
		const resultFailed = isFailedResult(result);
		if (!resultFailed && result.handoff) handoffs++;
		const output = resultFailed ? capText(getResultOutput(result), 1024) : truncateParallelOutput(getResultOutput(result));
		summaries.push(`### [${result.agent}] ${resultFailed ? "failed" : result.handoff ? "handoff" : "completed"}\n\n${output}`);
	}
	return `Parallel: ${handoffs ? `${succeeded - handoffs} completed; ${handoffs} handed off` : `${succeeded}/${results.length} succeeded`}${failed > 0 ? `; ${failed} failed` : ""}\n\n${summaries.join("\n\n---\n\n")}`;
}

export function firstTextLines(value: string, maxLines: number): string {
	let end = 0;
	for (let line = 0; line < maxLines; line++) {
		const newline = value.indexOf("\n", end);
		if (newline < 0) return value;
		if (line === maxLines - 1) return value.slice(0, newline);
		end = newline + 1;
	}
	return value;
}

function resultStateCounts(results: readonly SingleResult[], target?: ResultStateCounts): ResultStateCounts {
	const counts = target ?? { waiting: 0, running: 0, succeeded: 0, failed: 0 };
	counts.waiting = 0;
	counts.running = 0;
	counts.succeeded = 0;
	counts.failed = 0;
	for (const result of results) {
		if (result.exitCode === -1 && result.startedAt === undefined) counts.waiting++;
		else if (result.exitCode === -1) counts.running++;
		else if (isFailedResult(result)) counts.failed++;
		else counts.succeeded++;
	}
	return counts;
}

function renderAgentStatus(
	result: SingleResult,
	theme: { fg: (color: any, text: string) => string; bold: (text: string) => string },
	now: number,
): string {
	let icon: string;
	let status: string;
	if (result.startedAt === undefined && result.exitCode === -1) {
		icon = theme.fg("muted", "○");
		status = "waiting";
	} else {
		const elapsed = formatElapsedMs(result.startedAt === undefined ? 0 : (result.completedAt ?? now) - result.startedAt);
		if (result.exitCode === -1) {
			icon = theme.fg("warning", "⏳");
			status = `working ${elapsed}`;
		} else if (isFailedResult(result)) {
			icon = theme.fg("error", "✗");
			status = result.startedAt === undefined ? "failed before launch" : `failed after ${elapsed}`;
		} else {
			icon = theme.fg("success", "✓");
			status = `completed in ${elapsed}`;
		}
	}
	const step = result.step === undefined ? "" : theme.fg("muted", `#${result.step} `);
	return `${icon} ${step}${theme.fg("toolTitle", theme.bold(result.agent))} ${theme.fg("muted", status)}\n` +
		`  ${theme.fg("dim", `model: ${result.model ?? "—"} · ${formatAgentUsage(result.usage)}${result.recentTool ? " · " + result.recentTool : ""}`)}`;
}

export async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
	onFailure?: () => void,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	let firstError: unknown;
	let stopped = false;
	async function runWorker(): Promise<void> {
		while (!stopped) {
			const current = nextIndex++;
			if (current >= items.length) return;
			try {
				results[current] = await fn(items[current], current);
			} catch (error) {
				if (firstError === undefined) firstError = error;
				stopped = true;
				onFailure?.();
			}
		}
	}
	const workers: Promise<void>[] = new Array(limit);
	for (let index = 0; index < limit; index++) workers[index] = runWorker();
	await Promise.all(workers);
	if (firstError !== undefined) throw firstError;
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	try {
		const safeName = agentName.replace(UNSAFE_FILE_NAME_PATTERN, "_");
		const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
		await withFileMutationQueue(filePath, async () => {
			await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
		});
		return { dir: tmpDir, filePath };
	} catch (error) {
		try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* preserve primary failure */ }
		throw error;
	}
}

export function windowsTaskkillPath(systemRoot = process.env.SystemRoot): string {
	const root = systemRoot && path.win32.isAbsolute(systemRoot) ? systemRoot : "C:\\Windows";
	return path.win32.join(root, "System32", "taskkill.exe");
}

function forceKillProcessTree(pid: number): void {
	try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ } }
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw new Error(`Cannot verify whether owned subagent PID ${pid} stopped: ${error instanceof Error ? error.message : String(error)}`);
	}
}

class SubagentProcessCleanupError extends Error {}
async function closeWorkspaceChannel(channel?: SubagentExecutionServer): Promise<void> {
	try { await channel?.dispose(); }
	catch (error) { throw new SubagentProcessCleanupError(error instanceof Error ? error.message : String(error)); }
}

/** Root exit must not cancel escalation while its owned POSIX group still has descendants. */
export function finishCancelledProcessGroup(pid: number | undefined): void {
	if (process.platform === "win32" || !pid || pid <= 0) return;
	try { process.kill(-pid, "SIGKILL"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

export function killProcessTree(pid: number | undefined): ReturnType<typeof setTimeout> | undefined {
	if (!pid || pid <= 0) return undefined;
	if (process.platform === "win32") {
		const result = spawnSync(windowsTaskkillPath(), ["/PID", `${pid}`, "/T", "/F"], {
			shell: false,
			stdio: "ignore",
			windowsHide: true,
			timeout: 10_000,
		});
		if (result.error) throw new Error(`System32 taskkill failed for PID ${pid}: ${result.error.message}`);
		if (result.status !== 0 && processIsAlive(pid)) {
			throw new Error(`System32 taskkill exited with status ${result.status ?? "unknown"}; PID ${pid} is still running`);
		}
		return undefined;
	}
	try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* already exited */ } }
	// Pass pid as a timer argument instead of allocating a delayed closure. The
	// caller owns this escalation handle and clears it when the child exits.
	const timer = setTimeout(forceKillProcessTree, 5000, pid);
	timer.unref();
	return timer;
}

export function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const executable = fs.realpathSync.native(process.execPath);
	const sourceLauncher = process.env.SP_SOURCE_LAUNCHER;
	if (sourceLauncher && path.isAbsolute(sourceLauncher)) {
		let trustedLauncher: string | undefined;
		try { trustedLauncher = fs.realpathSync.native(sourceLauncher); } catch { /* Fall through. */ }
		if (trustedLauncher) return { command: executable, args: [trustedLauncher, ...args] };
	}
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && path.isAbsolute(currentScript)) {
		let trustedScript: string | undefined;
		try { trustedScript = fs.realpathSync.native(currentScript); } catch { /* Fail closed below. */ }
		if (trustedScript) return { command: executable, args: [trustedScript, ...args] };
	}

	const execName = path.basename(executable).toLowerCase();
	const isGenericRuntime = GENERIC_RUNTIME_PATTERN.test(execName);
	if (!isGenericRuntime) return { command: executable, args };
	throw new Error("Cannot locate a trusted absolute Pi executable; refusing PATH/cwd lookup");
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

function emitSingleResultUpdate(
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	result: SingleResult,
): void {
	if (!onUpdate) return;
	onUpdate({
		content: [{ type: "text", text: result.exitCode === -1 ? "Subagent running" : "Subagent finished" }],
		details: makeDetails([result]),
	});
}

class NumberCompletion {
	readonly promise: Promise<number>;
	private resolvePromise!: (value: number) => void;

	constructor() {
		this.promise = new Promise<number>((resolve) => { this.resolvePromise = resolve; });
	}

	resolve(value: number): void {
		this.resolvePromise(value);
	}
}

export class SubagentProcessRun {
	private readonly proc: ChildProcessByStdio<null, Readable, Readable>;
	private readonly completion = new NumberCompletion();
	private readonly stdoutDecoder = new StringDecoder("utf8");
	private readonly stderrTail = new StderrTail(MAX_STDERR_BYTES);
	private readonly stdoutListener = this.onStdoutData.bind(this);
	private readonly stderrListener = this.onStderrData.bind(this);
	private readonly closeListener = this.onClose.bind(this);
	private readonly errorListener = this.onError.bind(this);
	private readonly abortListener = this.onAbort.bind(this);
	private readonly controlFailure = this.onControlFailure.bind(this);
	private readonly control: SubagentControl | undefined;
	private readonly signal: AbortSignal | undefined;
	private readonly result: SingleResult;
	private progress: SingleResult | undefined;
	private appendUsage?: RecordSubagentUsage;
	private usageRecord?: UsageRecord;
	private usageError?: string;
	private buffer = "";
	private jsonTransportBytes = 0;
	private jsonTransportEventCount = 0;
	private retainedJsonEventCount = 0;
	private forceKillTimer: ReturnType<typeof setTimeout> | undefined;
	private abortListenerAttached = false;
	private killRequested = false;
	private childClosed = false;
	private settled = false;
	wasAborted = false;
	cleanupError: string | undefined;

	constructor(
		args: string[],
		childCwd: string,
		execution: ResolvedSubagentExecution | undefined,
		allowBash: boolean,
		signal: AbortSignal | undefined,
		result: SingleResult,
		control?: SubagentControl,
		workspace?: SubagentExecutionServer,
		progress?: SingleResult,
		appendUsage?: RecordSubagentUsage,
	) {
		this.appendUsage = appendUsage;
		this.control = control;
		this.signal = signal;
		this.result = result;
		this.progress = progress;
		const invocation = getPiInvocation(args);
		this.proc = spawn(invocation.command, invocation.args, {
			cwd: childCwd,
			env: buildChildEnvironment(process.env, execution?.authEnv ?? {}, {
				SP_SUBAGENT_WORKSPACE: childCwd,
				SP_SUBAGENT_ALLOW_BASH: allowBash ? "1" : "0",
				SP_SUBAGENT_CONTROL: control ? "1" : "0",
				SP_SUBAGENT_PARENT_EXECUTION: workspace ? "1" : "0",
			}),
			shell: false,
			windowsHide: true,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		}) as ChildProcessByStdio<null, Readable, Readable>;
		control?.attach(this.proc, this.controlFailure);
		workspace?.attach(this.proc, this.controlFailure);
	}
	private onControlFailure(reason: string): void {
		this.result.errorMessage = capText(reason, 4096);
		this.requestProcessTreeKill();
	}

	run(): Promise<number> {
		this.proc.stdout.on("data", this.stdoutListener);
		this.proc.stderr.on("data", this.stderrListener);
		this.proc.once("close", this.closeListener);
		this.proc.once("error", this.errorListener);
		if (this.signal) {
			if (this.signal.aborted) this.onAbort();
			else {
				this.signal.addEventListener("abort", this.abortListener, { once: true });
				this.abortListenerAttached = true;
			}
		}
		return this.completion.promise;
	}

	private onAbort(): void {
		this.wasAborted = true;
		this.requestProcessTreeKill();
	}

	private requestProcessTreeKill(): void {
		if (this.killRequested || this.childClosed) return;
		this.killRequested = true;
		try {
			this.forceKillTimer = killProcessTree(this.proc.pid);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			this.cleanupError = `Subagent process-tree cleanup failed: ${reason}`;
			this.result.errorMessage = capText(`${this.result.errorMessage ? `${this.result.errorMessage} ` : ""}Process cleanup failed: ${reason}.`, 4096);
			try { this.proc.kill("SIGKILL"); } catch { /* Exact child may already have exited. */ }
		}
	}

	private processLine(line: string): boolean {
		if (line.length === 0) return true;
		const lineBytes = Buffer.byteLength(line, "utf8");
		this.jsonTransportBytes += lineBytes + 1;
		this.jsonTransportEventCount++;
		let limitReason = jsonEventLimitReason(lineBytes, 0)
			?? jsonTransportLimitReason(this.jsonTransportBytes, this.jsonTransportEventCount);
		if (limitReason) {
			this.result.errorMessage = limitReason;
			this.requestProcessTreeKill();
			return false;
		}
		let event: any;
		try { event = JSON.parse(line); }
		catch { return true; }
		if (!event || typeof event !== "object") return true;
		const eventType = event.type;
		if (eventType === "message_end" && event.message) {
			this.retainedJsonEventCount++;
			limitReason = jsonEventLimitReason(0, this.retainedJsonEventCount);
			if (limitReason) {
				this.result.errorMessage = limitReason;
				this.requestProcessTreeKill();
				return false;
			}
		}
		if (eventType === "message_end" && event.message) {
			if (this.appendUsage && event.message.usage) {
				const msg = event.message;
				if (msg.role === "assistant") this.observeUsage("subagent", msg.provider, msg.responseModel ?? msg.model, msg.usage);
				else if (msg.role === "toolResult") this.observeUsage("subagent-tool", "tool", msg.toolName, msg.usage);
			}
			const message = appendBoundedMessage(this.result.messages, event.message as Message, lineBytes);
			if (message.role === "assistant") {
				this.result.usage.turns++;
				const usage = message.usage;
				if (usage) {
					this.result.usage.input += usage.input || 0;
					this.result.usage.output += usage.output || 0;
					this.result.usage.cacheRead += usage.cacheRead || 0;
					this.result.usage.cacheWrite += usage.cacheWrite || 0;
					this.result.usage.cost += usage.cost?.total || 0;
					this.result.usage.contextTokens = usage.totalTokens || 0;
				}
				if (!this.result.model && message.model) this.result.model = message.model;
				if (message.stopReason) this.result.stopReason = message.stopReason;
				if (message.errorMessage) this.result.errorMessage = message.errorMessage;
			}
			if (message.role === "toolResult" && typeof message.toolName === "string") this.result.recentTool = capText(message.toolName, 80);
			else if (message.role === "assistant" && Array.isArray(message.content)) for (const block of message.content)
				if (block.type === "toolCall" && typeof block.name === "string") this.result.recentTool = capText(block.name, 80);
			if (this.progress) copyNativeProgress(this.progress, this.result);
		} else if (eventType === "subagent_compaction_usage" && this.appendUsage) {
			this.observeUsage("subagent-compaction", "summary", "unattributed", event.usage);
		}
		return true;
	}

	private onStdoutData(data: Buffer): void {
		if (this.settled) return;
		this.buffer += this.stdoutDecoder.write(data);
		let lineStart = 0;
		for (let newline = this.buffer.indexOf("\n"); newline >= 0; newline = this.buffer.indexOf("\n", lineStart)) {
			if (!this.processLine(this.buffer.slice(lineStart, newline))) {
				this.buffer = "";
				return;
			}
			lineStart = newline + 1;
		}
		if (lineStart > 0) this.buffer = this.buffer.slice(lineStart);
		const limitReason = jsonEventLimitReason(Buffer.byteLength(this.buffer, "utf8"), 0);
		if (limitReason) {
			this.result.errorMessage = limitReason;
			this.requestProcessTreeKill();
			this.buffer = "";
		}
	}

	/** One numeric accumulator per child. A model or reporting-mode switch closes the previous group. */
	private observeUsage(kind: UsageRecord["kind"], rawProvider: unknown, rawModel: unknown, usage: UsageRecord["usage"]): void {
		if (this.usageError || !usage || typeof usage !== "object") return;
		if (typeof rawProvider !== "string" || !rawProvider || typeof rawModel !== "string" || !rawModel) return;
		const provider = rawProvider.length <= 256 ? rawProvider : "(oversized provider ID)";
		const model = rawModel.length <= 256 ? rawModel : "(oversized model ID)";
		const reported = typeof usage.cacheReadReported === "boolean" ? usage.cacheReadReported : undefined;
		let record = this.usageRecord;
		if (!record || record.kind !== kind || record.provider !== provider || record.model !== model ||
			record.usage.cacheReadReported !== reported) {
			this.flushUsage();
			if (this.usageError) return;
			record = this.usageRecord = { kind, provider, model, usage: {
				input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cacheReadReported: reported,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			} };
		}
		const total = record.usage;
		total.input += finiteUsage(usage.input);
		total.output += finiteUsage(usage.output);
		total.cacheRead += finiteUsage(usage.cacheRead);
		total.cacheWrite += finiteUsage(usage.cacheWrite);
		total.totalTokens += finiteUsage(usage.totalTokens);
		if (usage.reasoning !== undefined) total.reasoning = (total.reasoning ?? 0) + finiteUsage(usage.reasoning);
		if (usage.cacheWrite1h !== undefined) total.cacheWrite1h = (total.cacheWrite1h ?? 0) + finiteUsage(usage.cacheWrite1h);
		total.cost.input += finiteUsage(usage.cost?.input);
		total.cost.output += finiteUsage(usage.cost?.output);
		total.cost.cacheRead += finiteUsage(usage.cost?.cacheRead);
		total.cost.cacheWrite += finiteUsage(usage.cost?.cacheWrite);
		total.cost.total += finiteUsage(usage.cost?.total);
	}

	private flushUsage(): void {
		const record = this.usageRecord;
		this.usageRecord = undefined;
		if (!record) return;
		try { this.appendUsage!(record); }
		catch (error) { this.usageError = capText(error instanceof Error ? error.message : String(error), 1024); }
	}

	private onStderrData(data: Buffer): void {
		if (!this.settled) this.stderrTail.push(data);
	}

	private onClose(code: number | null): void {
		if (this.settled) return;
		this.childClosed = true;
		if (this.killRequested) {
			try { finishCancelledProcessGroup(this.proc.pid); }
			catch (error) { this.cleanupError ??= `Subagent process-group cleanup failed: ${error instanceof Error ? error.message : String(error)}`; }
		}
		this.control?.finish();
		this.result.stderr = this.stderrTail.take();
		this.buffer += this.stdoutDecoder.end();
		if (this.buffer.trim()) this.processLine(this.buffer);
		this.settle(code ?? (this.wasAborted ? 1 : 0));
	}

	private onError(error: Error): void {
		if (this.settled) return;
		this.childClosed = true;
		this.result.stderr = this.stderrTail.take();
		this.result.errorMessage = capText(`Failed to start subagent: ${error.message}`, 4096);
		this.settle(1);
	}

	private settle(exitCode: number): void {
		if (this.settled) return;
		this.settled = true;
		this.flushUsage();
		this.appendUsage = undefined;
		if (this.usageError) this.result.stderr += `\nCould not record child usage: ${this.usageError}`;
		this.dispose();
		this.completion.resolve(exitCode);
	}

	private dispose(): void {
		this.progress = undefined;
		this.control?.dispose();
		if (this.forceKillTimer) clearTimeout(this.forceKillTimer);
		if (this.abortListenerAttached) this.signal?.removeEventListener("abort", this.abortListener);
		this.forceKillTimer = undefined; this.abortListenerAttached = false;
		this.proc.stdout.off("data", this.stdoutListener);
		this.proc.stderr.off("data", this.stderrListener);
		this.proc.off("close", this.closeListener);
		this.proc.off("error", this.errorListener);
		this.buffer = "";
	}
}

async function runSingleAgent(
	policy: DelegatedTaskPolicy,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	execution: ResolvedSubagentExecution | undefined,
	control: SubagentControl,
	progress?: SingleResult,
	appendUsage?: RecordSubagentUsage,
): Promise<SingleResult> {
	const agent = findAgent(agents, agentName);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: EMPTY_MESSAGES,
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: EMPTY_USAGE,
			step,
		};
	}

	if (agent.source === "project" && policy.source !== "primary") {
		return {
			agent: agentName,
			agentSource: agent.source,
			task,
			exitCode: 1,
			messages: EMPTY_MESSAGES,
			stderr: "Project-local agents cannot be delegated to an additional or full-access-exact workspace.",
			usage: EMPTY_USAGE,
			step,
		};
	}

	const args: string[] = [
		"--mode",
		"json",
		"--subagent-stream",
		"-p",
		"--no-session",
		"--no-extensions",
		"--extension",
		CHILD_GUARD_PATH,
		"--no-skills",
		"--no-prompt-templates",
	];
	appendSubagentModelArgs(args, execution);
	const toolPolicy = effectiveTools(agent, policy.allowMutation, policy.parentExecution?.profile.mode);
	args.push("--tools", toolPolicy.tools.join(","));

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: -1,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: execution ? `${execution.provider}/${execution.model}` : undefined,
		startedAt: Date.now(),
		step,
		recentTool: undefined,
	};

	if (progress) copyNativeProgress(progress, currentResult);
	emitSingleResultUpdate(onUpdate, makeDetails, currentResult);
	let primaryError: unknown;
	let executionOwner: SubagentExecution | undefined;
	let workspaceChannel: SubagentExecutionServer | undefined;
	try {
		if (task.length > MAX_TASK_CHARS) throw new Error(`Task exceeds ${MAX_TASK_CHARS} characters`);
		policy.assertCurrent();
		const childCwd = canonicalWorkspace(policy.canonicalCwd);
		if (childCwd !== policy.canonicalCwd) throw new Error("Delegated child cwd changed after permission authorization.");
		{
			const tmp = await writePromptToTempFile(agent.name, `${agent.systemPrompt}\n\n${CHILD_RESPONSIBILITIES}`);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		args.push(`Task: ${task}`);
		signal?.throwIfAborted();
		const identity = fs.statSync(childCwd, { bigint: true });
		if (canonicalWorkspace(childCwd) !== policy.canonicalCwd || identity.dev !== policy.device || identity.ino !== policy.inode || !identity.isDirectory()) {
			throw new Error("Delegated workspace identity changed before subagent launch.");
		}
		policy.assertCurrent();
		if (policy.parentExecution) {
			if (!signal) throw new Error("Delegated execution requires a task lifetime signal");
			executionOwner = policy.parentExecution.open({
				profile: { ...policy.parentExecution.profile, cwd: childCwd, writable: policy.allowMutation },
				toolCallId: policy.parentToolCallId!, tools: toolPolicy.tools, signal, assertCurrent: policy.assertCurrent,
			});
			workspaceChannel = new SubagentExecutionServer(executionOwner);
		}
		const processRun = new SubagentProcessRun(
			args,
			childCwd,
			execution,
			toolPolicy.allowBash,
			signal,
			currentResult,
			control,
			workspaceChannel,
			progress,
			appendUsage,
		);
		const exitCode = await processRun.run();
		await closeWorkspaceChannel(workspaceChannel);

		currentResult.exitCode = exitCode;
		currentResult.completedAt = Date.now();
		currentResult.handoff = control.handoffReason;
		emitSingleResultUpdate(onUpdate, makeDetails, currentResult);
		if (processRun.cleanupError) throw new SubagentProcessCleanupError(processRun.cleanupError);
		if (processRun.wasAborted) {
			currentResult.exitCode = 1;
			currentResult.errorMessage = executionOwner?.failureReason ?? "Subagent was aborted";
			return currentResult;
		}
		return currentResult;
	} catch (error) {
		primaryError = error;
		if (currentResult.exitCode === -1) {
			currentResult.exitCode = 1;
			currentResult.completedAt = Date.now();
			currentResult.errorMessage = capText(error instanceof Error ? error.message : String(error), 4096);
			emitSingleResultUpdate(onUpdate, makeDetails, currentResult);
		}
		throw error;
	} finally {
		if (progress) copyNativeProgress(progress, currentResult);
		control.dispose();
		await closeWorkspaceChannel(workspaceChannel);
		if (tmpPromptDir) {
			try {
				fs.rmSync(tmpPromptDir, { recursive: true, force: true });
			} catch (error) {
				throw subagentCleanupError(primaryError, tmpPromptDir, error);
			}
		}
	}
}

const AGENT_ROLE_DESCRIPTION = "Registered agent role, not a task label. Choose an available role such as planner, reviewer, scout, or worker; put custom names such as audit-lsp in task.";
const DISCOVER_TASK_CONTROL = 'If neither control is exposed and tool_search is available, use tool_search({query:"subagent_tasks",exact:true}) before requesting background execution.';

const TaskItem = Type.Object({
	...assignmentProperties,
	agent: Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$", description: AGENT_ROLE_DESCRIPTION }),
	task: Type.String({ minLength: 1, maxLength: MAX_TASK_CHARS, description: "Delegated task" }),
	cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Task working directory" })),
	readOnly: Type.Optional(Type.Boolean({ description: "Remove write, edit, and bash" })),
}, { additionalProperties: false });

const ChainItem = Type.Object({
	...assignmentProperties,
	agent: Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$", description: AGENT_ROLE_DESCRIPTION }),
	task: Type.String({ minLength: 1, maxLength: MAX_TASK_CHARS, description: "Task; may use {previous}" }),
	cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Step working directory" })),
	readOnly: Type.Optional(Type.Boolean({ description: "Remove write, edit, and bash" })),
}, { additionalProperties: false });

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Agent source: user (default), project, or both.',
	default: "user",
});

export function subagentParameters(limits: SubagentLimits) { return Type.Object({
	scope: Type.Optional(assignmentProperties.scope),
	deliverable: Type.Optional(assignmentProperties.deliverable),
	stopCondition: Type.Optional(assignmentProperties.stopCondition),
	agent: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$", description: `Single-mode ${AGENT_ROLE_DESCRIPTION}` })),
	task: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_TASK_CHARS, description: "Task for single mode" })),
	tasks: Type.Optional(Type.Array(TaskItem, { minItems: 1, maxItems: limits.maxTasks, description: `Independent parallel tasks; at most ${limits.maxConcurrent} running, remainder queued` })),
	chain: Type.Optional(Type.Array(ChainItem, { minItems: 1, maxItems: limits.maxTasks, description: "Dependent sequential tasks" })),
	background: Type.Optional(Type.Boolean({ description: `Omit for foreground execution and a final result. Set true only in a live TUI/RPC session with the built-in tasks or subagent_tasks control active. ${DISCOVER_TASK_CONTROL} Accepted tasks return IDs and notify on completion. Tasks stop when the session closes.` })),
	checkpoint: Type.Optional(Type.Boolean({ description: "Opt in to completed context including prompts/tool arguments: 1 MiB / 128 messages, early handoff at 768 KiB / 96 messages. Plan bounded phases before delegation. Persistent session required; no images or hidden reasoning. Storage/corruption errors still stop the task." })),
	resumeTaskId: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Single mode only: continue a terminal task's checkpoint as a NEW task with a fresh instruction. Requires the same role/workspace identity and current authorization. Does not replay unfinished tools; inspect current files first." })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Confirm project agents; defaults true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Single-task working directory" })),
	readOnly: Type.Optional(Type.Boolean({ description: "Single-task read-only downgrade" })),
}, { additionalProperties: false }); }

export function assertTaskCount(input: unknown, limits: SubagentLimits): void {
	if (!input || typeof input !== "object") return;
	const params = input as { tasks?: unknown; chain?: unknown };
	for (const items of [params.tasks, params.chain]) {
		if (Array.isArray(items) && items.length > limits.maxTasks) {
			throw new Error(`Subagent task limit exceeded: requested ${items.length}, maximum ${limits.maxTasks}. Split into smaller batches; no task was started.`);
		}
	}
}

function taskStatus(task: ManagedSubagentTask): string {
	return formatManagedTask(task);
}

interface PreparedBatch {
	params: import("typebox").Static<ReturnType<typeof subagentParameters>>;
	agents: AgentConfig[];
	executions: ReadonlyMap<string, ResolvedSubagentExecution | undefined>;
	runManaged: (index: number, task: string, step: number | undefined, update: OnUpdateCallback | undefined, details: (results: SingleResult[]) => SubagentDetails) => Promise<SingleResult>;
	makeDetails: (mode: SubagentDetails["mode"]) => (results: SingleResult[]) => SubagentDetails;
	publish: OnUpdateCallback | undefined;
	executionSignal: AbortSignal;
}

async function executePreparedBatch(batch: PreparedBatch): Promise<AgentToolResult<SubagentDetails>> {
	const { params, agents, executions, runManaged, makeDetails, publish, executionSignal } = batch;
	if (params.chain && params.chain.length > 0) {
		const chainDetails = makeDetails("chain");
		const results: SingleResult[] = [];
		const chainResults: SingleResult[] = new Array(params.chain.length);
		for (let i = 0; i < params.chain.length; i++) {
			const step = params.chain[i];
			const execution = executions.get(step.agent);
			chainResults[i] = {
				agent: step.agent,
				agentSource: findAgent(agents, step.agent)?.source ?? "unknown",
				task: step.task,
				exitCode: -1,
				messages: EMPTY_MESSAGES,
				stderr: "",
				usage: EMPTY_USAGE,
				model: execution ? `${execution.provider}/${execution.model}` : undefined,
				step: i + 1,
			};
		}
		let previousOutput = "";

		for (let i = 0; i < params.chain.length; i++) {
			const step = params.chain[i];
			const taskWithContext = expandPreviousPlaceholder(step.task, previousOutput);

			const chainUpdate: OnUpdateCallback | undefined = publish
				? (partial) => {
						const currentResult = partial.details?.results[0];
						if (currentResult) {
							chainResults[i] = currentResult;
							publish({
								content: partial.content,
								details: chainDetails(chainResults),
							});
						}
					}
				: undefined;

			const result = await runManaged(i, taskWithContext, i + 1, chainUpdate, chainDetails);
			results.push(result);
			chainResults[i] = result;

			const isError = isFailedResult(result);
			if (isError) throw new Error(`Chain stopped at step ${i + 1} (${step.agent}): ${capText(getResultOutput(result), PER_TASK_OUTPUT_CAP)}`);
			if (result.handoff) return { content: [{ type: "text", text: `Chain paused after step ${i + 1}; dependent steps were not started.\n${getResultOutput(result)}` }], details: chainDetails(results) };
			previousOutput = getFinalOutput(result.messages);
		}
		return {
			content: [{ type: "text", text: getFinalOutput(results[results.length - 1].messages) || "(no output)" }],
			details: chainDetails(results),
		};
	}

	if (params.tasks && params.tasks.length > 0) {
		const parallelDetails = makeDetails("parallel");

		// Track all results for streaming updates
		const allResults: SingleResult[] = new Array(params.tasks.length);

		// Initialize placeholder results
		for (let i = 0; i < params.tasks.length; i++) {
			const execution = executions.get(params.tasks[i].agent);
			allResults[i] = {
				agent: params.tasks[i].agent,
				agentSource: "unknown",
				task: params.tasks[i].task,
				exitCode: -1, // -1 = still running
				messages: EMPTY_MESSAGES,
				stderr: "",
				usage: EMPTY_USAGE,
				model: execution ? `${execution.provider}/${execution.model}` : undefined,
			};
		}

		const emitParallelUpdate = () => {
			if (publish) {
				const { waiting, running } = resultStateCounts(allResults);
				const done = allResults.length - waiting - running;
				publish({
					content: [
						{ type: "text", text: `Parallel: ${done}/${allResults.length} done, ${running} running...` },
					],
					details: parallelDetails(allResults),
				});
			}
		};

		const results = await mapWithConcurrencyLimit(params.tasks, params.tasks.length, async (t, index) => {
			const result = await runManaged(index, t.task, undefined,
				// Per-task update callback
				publish ? (partial) => {
					if (partial.details?.results[0]) {
						allResults[index] = partial.details.results[0];
						emitParallelUpdate();
					}
				} : undefined,
				parallelDetails,
			);
			const previous = allResults[index];
			allResults[index] = result;
			if (previous.exitCode === -1 || previous.exitCode !== result.exitCode || previous.errorMessage !== result.errorMessage) emitParallelUpdate();
			return result;
		});

		const summaryText = formatParallelResultText(results, executionSignal.aborted);
		return {
			content: [
				{
					type: "text",
					text: summaryText,
				},
			],
			details: parallelDetails(results),
		};
	}

	if (params.agent && params.task) {
		const singleDetails = makeDetails("single");
		const result = await runManaged(0, params.task, undefined, publish, singleDetails);
		const isError = isFailedResult(result);
		if (isError) throw new Error(`Agent ${result.stopReason || "failed"}: ${capText(getResultOutput(result), PER_TASK_OUTPUT_CAP)}`);
		return {
			content: [{ type: "text", text: getResultOutput(result) }],
			details: singleDetails([result]),
		};
	}

	throw new Error("Invalid subagent parameters");
}

export default function (pi: ExtensionAPI) {
	if (!SUPPORTED_SP_VERSION_PATTERN.test(VERSION)) {
		console.warn(`@super-pi/subagent disabled: Pi ${VERSION} is unsupported (requires 1.x or 0.84.x).`);
		return;
	}
	const limits = loadSubagentLimits();
	const scheduler = new SubagentScheduler(limits);
	const tasks = new SubagentTasks(limits.maxTasks);
	const pending = new Set<Promise<unknown>>();
	// Only live checkpoint children; bounded by scheduler capacity and removed on every exit.
	const controls = new Map<string, SubagentControl>();
	// Native TUI lookup only. Active reservations bound its rows; no provider/progress subscription.
	const liveProgress = new Map<string, NativeSubagentProgress>();
	// One entry per eligible single call, bounded by the existing task reservation.
	const foreground = new Map<string, { owner: ForegroundTask<AgentToolResult<SubagentDetails>>; policy: DelegatedTaskPolicy; workspace: string; signal: AbortSignal; agentScope: AgentScope; toolCallId: string; progress?: NativeSubagentProgress }>();
	let authority = new AbortController();
	let closed = false;
	let cleanupFailure: string | undefined;
	let changingSession = 0;
	let boundaryChanging = false;
	const revokeExecution = (): void => {
		boundaryChanging = true;
		authority.abort(new Error("Subagent execution boundary changed; submit a fresh request."));
		tasks.cancelAll();
	};
	const drain = async (): Promise<void> => {
		changingSession++;
		authority.abort(new Error("Subagent session branch changed; submit a fresh request."));
		tasks.cancelAll();
		try { await Promise.allSettled(pending); }
		finally {
			authority = new AbortController();
			changingSession--;
			tasks.onBackgroundChange?.();
		}
	};
	pi.registerExecutionOwner?.("subagent", { revoke: revokeExecution, async drain() {
		try { await drain(); if (cleanupFailure) throw new Error(cleanupFailure); }
		finally { boundaryChanging = false; }
	} });
	pi.on("session_before_tree", drain);
	pi.on("session_start", async (_event, ctx) => { await drain(); configureTaskHistory(tasks, "subagent", ctx); });
	const removePermissionListener = pi.events.on(SESSION_PERMISSION_EVENT, drain);
	pi.on("session_shutdown", async () => {
		closed = true;
		taskRegistration.unregister();
		removePermissionListener();
		authority.abort(new Error("Subagent session closed."));
		tasks.cancelAll();
		scheduler.dispose();
		await Promise.allSettled(pending);
		pending.clear();
		for (const progress of liveProgress.values()) progress.close();
		liveProgress.clear();
		tasks.dispose();
		if (cleanupFailure) throw new Error(cleanupFailure);
	});
	pi.registerCommand("subagent-limits", {
		description: "Show effective subagent limits, hard ceilings and configuration path",
		handler: async (_args, ctx) => ctx.ui.notify(`${describeSubagentLimits(limits)}\nConfig: ${SUBAGENT_LIMITS_PATH}; reload after editing.`, "info"),
	});
	const listTasks = (): string => {
		let text = `${scheduler.active}/${limits.maxConcurrent} running · ${scheduler.outstanding}/${limits.maxTasks} active/queued · ${scheduler.reserved}/${limits.maxTasks} reserved`;
		for (const task of tasks.values()) text += `\n${taskStatus(task)}${foreground.has(task.id) ? " · foreground single" : ""}`;
		return text;
	};
	const controlParameters = Type.Object({
		action: StringEnum(["list", "status", "wait", "cancel", "steer"] as const),
		id: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
		text: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Steer only: refine the running checkpoint task within its original assignment and permissions." })),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 60_000, description: "Wait only; default 10000 ms" })),
	}, { additionalProperties: false });
	const assertBackgroundContext = (ctx: ExtensionContext, operation: "launch" | "manage"): void => {
		const retry = operation === "launch"
			? " No subagent was started. If foreground work fits the request, omit background or set background: false. If background is required and unavailable, report the blocker."
			: "";
		if (ctx.mode !== "tui" && ctx.mode !== "rpc") throw new Error(`Background subagents require a live TUI or RPC session.${retry}`);
		if (taskRegistration.controlsAvailable(ctx)) return;
		const activeTools = ctx.getActiveTools();
		if (activeTools.includes("subagent_tasks")) {
			for (const tool of pi.getAllTools()) if (tool.name === "subagent_tasks" && tool.parameters === controlParameters) return;
		}
		const discovery = operation === "launch" && activeTools.includes("tool_search") ? ` ${DISCOVER_TASK_CONTROL}` : "";
		throw new Error(`To use background subagents, activate the built-in tasks or subagent_tasks management tool in this session.${discovery}${retry}`);
	};
	const steerTask = (task: ManagedSubagentTask, text: string, ctx: ExtensionContext): string => {
		pi.assertExecutionCurrent?.();
		if (closed || changingSession || boundaryChanging || cleanupFailure) throw new Error("Subagent session is unavailable for steering.");
		assertBackgroundContext(ctx, "manage"); tasks.assertHistoryAvailable();
		if (task.state !== "running" || task.completedAt !== undefined) throw new Error("Only a running checkpoint task can receive corrections; queued, cancelling, terminal and historical tasks cannot restart.");
		task.controller?.signal.throwIfAborted();
		const control = controls.get(task.id);
		if (!control) throw new Error("This task has no live checkpoint control. Enable checkpoint: true before launching work that needs steering.");
		control.queueGuidance(text);
		return `Correction queued for ${task.id} after the current complete turn; current tools are not interrupted. ${control.guidanceStatus}`;
	};
	const taskRegistration = registerManagedTasks(pi, "subagent", {
		tasks, list: listTasks, guidance: `${describeSubagentLimits(limits)} A foreground single subagent can be transferred with /tasks background <id>; list IDs with /tasks. Parent-routed writers, same-workspace writers and batches/chains cannot transfer; use readOnly for background research.`,
		steer: steerTask,
		status: task => controls.has(task.id) ? `\n${controls.get(task.id)!.guidanceStatus}` : "",
		background(task, ctx) {
			pi.assertExecutionCurrent?.();
			if (closed || changingSession || boundaryChanging || cleanupFailure) throw new Error("Subagent session is unavailable for handoff.");
			assertBackgroundContext(ctx, "manage");
			tasks.assertHistoryAvailable();
			const entry = foreground.get(task.id);
			if (!entry || entry.owner.background) throw new Error("Only a waiting foreground single subagent can transfer; finished/background tasks and batches/chains cannot.");
			if (task.completedAt !== undefined || task.state === "cancelling") throw new Error("Completed or cancelling tasks cannot transfer to background.");
			entry.signal.throwIfAborted(); task.controller?.signal.throwIfAborted();
			assertBackgroundWorkspace(entry.policy, entry.workspace);
			entry.owner.detach({ content: [{ type: "text", text: `Subagent ${task.id} continues in the background. ${BACKGROUND_SUBAGENT_GUIDANCE}` }],
				details: { mode: "single", agentScope: entry.agentScope, projectAgentsDir: null, results: [], backgroundCount: 1 } });
			entry.progress?.close(); liveProgress.delete(entry.toolCallId);
			foreground.delete(task.id);
			tasks.markBackground(task);
		},
	});
	pi.registerTool(parentExecutionTool({
		name: "subagent_tasks", label: "Subagent tasks",
		description: `Manage session subagent tasks and saved history: list, status, wait, cancel, or steer one ID. Steer requires a running checkpoint task and text within its existing assignment: one pending correction, 4096 characters, at most 8 per task. It is delivered after a complete turn, without interrupting tools or granting permissions; acceptance is not consumption. Waiting (0–60000ms, at most 64 pending waits) never cancels execution. Prefer completion notifications to polling. Keep the latest ${limits.maxTasks} terminal tasks, at most 12000 characters per result. Persistent sessions restore historical results and mark unfinished work interrupted; memory-only sessions lose history on close. No replay, new permissions or current verification evidence.`,
		modelOnly: true,
		parameters: controlParameters,
		async execute(_id, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
			if (closed) throw new Error("Subagent session is closed.");
			if (params.action === "list") return { content: [{ type: "text", text: `${listTasks()}\n${tasks.historyStatus}` }], details: {} };
			if (!params.id) throw new Error("A subagent task ID is required.");
			if (params.action === "steer") {
				signal?.throwIfAborted();
				return { content: [{ type: "text", text: steerTask(tasks.get(params.id), params.text!, ctx) }], details: { id: params.id, accepted: true } };
			}
			const task = params.action === "cancel" ? tasks.cancel(params.id)
				: params.action === "wait" ? await tasks.wait(params.id, params.timeoutMs ?? 10_000, signal) : tasks.get(params.id);
			return { content: [{ type: "text", text: `${taskStatus(task)}${formatTaskCheckpoint(task)}${controls.has(task.id) ? `\n${controls.get(task.id)!.guidanceStatus}` : ""}${task.cwd ? `\nWorkspace: ${task.cwd}; branch: ${task.branchId ?? "root"}` : ""}${task.result === undefined ? "" : `\n\n${task.result}`}${tasks.historyError ? `\n\n${tasks.historyStatus}` : ""}` }],
				details: { task: { id: task.id, agent: task.agent, state: task.state, historical: task.recovered === true, cwd: task.cwd, branchId: task.branchId,
					checkpointAvailable: task.checkpointAvailable === true }, historyError: tasks.historyError } };
		},
	}));

	pi.registerCommand("subagent-model", {
		description: "Assign exact provider/model/thinking routes to subagent roles",
		handler: async (args, ctx) => {
			try {
				const command = parseModelAssignmentCommand(args);
				const assignments = loadModelAssignments();
				if (command.action === "interactive") {
					if (!ctx.hasUI) {
						ctx.ui.notify(formatModelAssignments(assignments), "info");
						return;
					}
					const scope: AgentScope = ctx.isProjectTrusted() ? "both" : "user";
					const agents = discoverAgents(canonicalWorkspace(ctx.cwd), scope).agents;
					const selected = await promptSubagentModelAssignment(ctx, agents, assignments);
					if (!selected) return;
					if (selected.action === "clear") {
						const removed = assignments.delete(selected.agent);
						if (removed) saveModelAssignments(assignments);
						ctx.ui.notify(
							removed
								? `Cleared model assignment for ${selected.agent}; it now inherits the parent session model.`
								: `${selected.agent} already inherits the parent session model.`,
							removed ? "info" : "warning",
						);
						return;
					}
					assignments.set(selected.agent, selected.assignment);
					saveModelAssignments(assignments);
					ctx.ui.notify(
						`Assigned ${selected.agent} → ${selected.assignment.provider}/${selected.assignment.model}${selected.assignment.thinkingLevel ? ` thinking:${selected.assignment.thinkingLevel}` : " (parent thinking level)"}.`,
						"info",
					);
					return;
				}
				if (command.action === "list") {
					ctx.ui.notify(formatModelAssignments(assignments), "info");
					return;
				}
				if (command.action === "clear-all") {
					assignments.clear();
					saveModelAssignments(assignments);
					ctx.ui.notify("Cleared all subagent model assignments; roles now inherit the parent session model.", "info");
					return;
				}
				if (command.action === "clear") {
					const removed = assignments.delete(command.agent);
					if (removed) saveModelAssignments(assignments);
					ctx.ui.notify(
						removed
							? `Cleared model assignment for ${command.agent}; it now inherits the parent session model.`
							: `No model assignment exists for ${command.agent}.`,
						removed ? "info" : "warning",
					);
					return;
				}

				const scope: AgentScope = ctx.isProjectTrusted() ? "both" : "user";
				const agents = discoverAgents(canonicalWorkspace(ctx.cwd), scope).agents;
				let roleExists = false;
				for (const agent of agents) {
					if (agent.name !== command.agent) continue;
					roleExists = true;
					break;
				}
				if (!roleExists) throw new Error(`Unknown subagent role: ${command.agent}`);
				const model = ctx.modelRegistry.find(command.assignment.provider, command.assignment.model);
				if (!model) {
					throw new Error(`Unknown provider/model: ${command.assignment.provider}/${command.assignment.model}`);
				}
				assignments.set(command.agent, {
					provider: model.provider,
					model: model.id,
					...(command.assignment.thinkingLevel ? { thinkingLevel: command.assignment.thinkingLevel } : {}),
				});
				saveModelAssignments(assignments);
				ctx.ui.notify(
					`Assigned ${command.agent} → ${model.provider}/${model.id}${command.assignment.thinkingLevel ? ` thinking:${command.assignment.thinkingLevel}` : ""}.`,
					"info",
				);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerTool(parentExecutionTool({
		name: "subagent",
		label: "Subagent",
		description: `Define each assignment before launch: choose a registered agent role (planner/reviewer/scout/worker), write the objective and known evidence in task, and specify scope, deliverable and stopCondition. For one child pass these five fields directly; for parallel tasks or a sequential chain define them on every item. Calling subagent with the definition starts the work. Omit background for the foreground result. Before setting background:true, check the current top-level tools for an active tasks or subagent_tasks control. ${DISCOVER_TASK_CONTROL} Task plus responsibility fields must fit 16384 characters. ${describeSubagentLimits(limits)} No token, turn or total execution time quotas. Explicit cancellation, session ownership and provider/transport timeouts still apply. ${CHECKPOINT_PLANNING} Current authorization is always required. ${DELEGATION_GUIDANCE}`,
		parameters: subagentParameters(limits),
		prepareArguments(input) {
			assertTaskCount(input, limits);
			assertAssignments(input);
			return input as import("typebox").Static<ReturnType<typeof subagentParameters>>;
		},
		// Session-owned tasks can outlive a Codemode script's execution window.
		modelOnly: true,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (closed) throw new Error("Subagent session is closed.");
			pi.assertExecutionCurrent?.();
			if (changingSession || boundaryChanging) throw new Error("Subagent session is changing; wait for previous tasks to stop.");
			if (cleanupFailure) throw new Error(cleanupFailure);
			configureTaskHistory(tasks, "subagent", ctx); tasks.assertHistoryAvailable();
			assertTaskCount(params, limits);
			assertAssignments(params);
			signal?.throwIfAborted();
			if (params.background) assertBackgroundContext(ctx, "launch");
			if (pending.size >= limits.maxTasks) throw new Error("Subagent preparation capacity exceeded; wait for an admitted call to finish.");
			// One admission deferred, replaced by the existing batch operation before handoff.
			let finishPreparation: (() => void) | undefined;
			let preparing: Promise<void> | undefined = new Promise<void>(resolve => { finishPreparation = resolve; });
			pending.add(preparing);
			try {
			const sessionAuthoritySignal = authority.signal;
			const agentScope: AgentScope = params.agentScope ?? "user";
			const confirmProjectAgents = params.confirmProjectAgents ?? true;
			// Trust is checked before touching project-local agent files. Confirmation can never substitute for trust.
			assertProjectAgentAccess(agentScope, ctx.isProjectTrusted(), ctx.hasUI, confirmProjectAgents);
			const trustedWorkspace = canonicalWorkspace(ctx.cwd);
			const discovery = discoverAgents(trustedWorkspace, agentScope);
			const agents = discovery.agents;
			const modelAssignments = loadModelAssignments();
			const executionFor = async (agentName: string): Promise<ResolvedSubagentExecution | undefined> => {
				const assignment = modelAssignments.get(agentName);
				const model = assignment
					? ctx.modelRegistry.find(assignment.provider, assignment.model)
					: ctx.model;
				if (assignment && !model) {
					throw new Error(`Assigned subagent model is unavailable: ${assignment.provider}/${assignment.model}. Update it with /subagent-model.`);
				}
				if (!model) return undefined;
				const auth = await ctx.modelRegistry.getProviderAuth(model.provider);
				return {
					provider: model.provider,
					model: model.id,
					thinkingLevel: assignment?.thinkingLevel ?? (ctx.thinkingLevel && ctx.thinkingLevel !== "off"
						? standardReasoning(ctx.thinkingLevel) : ctx.thinkingLevel),
					authEnv: (auth?.env ?? {}) as Record<string, string>,
				};
			};

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain") =>
				(results: SingleResult[]): SubagentDetails => snapshotSubagentDetails(mode, agentScope, discovery.projectAgentsDir, results);

			if (modeCount !== 1) throw new Error("Invalid parameters: provide exactly one of single, parallel, or chain mode");
			if (params.resumeTaskId && !hasSingle) throw new Error("Checkpoint continuation requires single mode with agent, task and cwd.");
			if ((params.checkpoint || params.resumeTaskId) && !tasks.persistent) throw new Error("Checkpoints require a persistent parent session; this session is memory-only.");
			const requestedCwds: (string | undefined)[] = [];
			const requestedAgentNames: string[] = [];
			if (params.chain) {
				for (const step of params.chain) {
					requestedCwds.push(step.cwd);
					requestedAgentNames.push(step.agent);
				}
			} else if (params.tasks) {
				for (const task of params.tasks) {
					requestedCwds.push(task.cwd);
					requestedAgentNames.push(task.agent);
				}
			} else {
				requestedCwds.push(params.cwd);
				requestedAgentNames.push(params.agent!);
			}
			const delegatedPolicies = consumeDelegatedTaskPolicies(params, requestedCwds, ctx.cwd, toolCallId);
			const authoritySignal = AbortSignal.any([sessionAuthoritySignal, delegatedPolicies[0]!.revocationSignal]);
			const foregroundSignal = signal ? AbortSignal.any([signal, authoritySignal]) : authoritySignal;
			assertSubagentBatchPreflight(agents, requestedAgentNames, delegatedPolicies, hasTasks);
			const continuation = params.resumeTaskId ? tasks.readCheckpoint(params.resumeTaskId) : undefined;
			if (continuation) {
				const policy = delegatedPolicies[0];
				const identity = fs.statSync(policy.canonicalCwd, { bigint: true });
				if (continuation.turns === 0) throw new Error("No completed turn is available to continue; inspect the workspace and submit a fresh task.");
				if (continuation.agent !== requestedAgentNames[0] || continuation.cwd !== policy.canonicalCwd || continuation.device !== String(identity.dev) || continuation.inode !== String(identity.ino)) throw new Error("Checkpoint role/workspace identity does not match this newly authorized task.");
			}
			if (params.background) {
				for (const policy of delegatedPolicies) assertBackgroundWorkspace(policy, trustedWorkspace);
			}
			const reservation = scheduler.reserve(delegatedPolicies, hasChain ? "chain" : "parallel");
			let progress: NativeSubagentProgress | undefined;
			try {
				const uniqueAgentNames = new Set(requestedAgentNames);

				if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
					const projectAgentNames: string[] = [];
					for (const name of uniqueAgentNames) {
						const agent = findAgent(agents, name);
						if (agent?.source === "project") projectAgentNames.push(agent.name);
					}

					if (projectAgentNames.length > 0) {
						const dir = discovery.projectAgentsDir ?? "(unknown)";
						const ok = await ctx.ui.confirm(
							"Run project-local agents?",
							`Agents: ${projectAgentNames.join(", ")}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
							{ signal: foregroundSignal },
						);
						foregroundSignal.throwIfAborted();
						if (!ok) throw new Error("Project-local agents were not approved");
					}
				}

				// Resolve every route and credential before launching the first child so a
				// bad later task cannot leave a partially started batch.
				const executions = new Map<string, ResolvedSubagentExecution | undefined>();
				for (const name of uniqueAgentNames) executions.set(name, await executionFor(name));
				foregroundSignal.throwIfAborted();
				const ownedTasks: ManagedSubagentTask[] = [];
				try {
					for (let i = 0; i < requestedAgentNames.length; i++) ownedTasks.push(tasks.create(requestedAgentNames[i], delegatedPolicies[i].canonicalCwd, ctx.sessionManager?.getLeafId(), params.background));
				} catch (error) {
					for (const record of ownedTasks) { record.controller?.abort(); tasks.finish(record, "Batch admission failed; no child was started.", true); }
					throw error;
				}
				if (!params.background && ctx.mode === "tui") {
					progress = new NativeSubagentProgress(requestedAgentNames, hasChain ? "chain" : hasTasks ? "parallel" : "single", agentScope, discovery.projectAgentsDir);
					liveProgress.set(toolCallId, progress);
				}
				const foregroundOwner = !params.background && hasSingle ? new ForegroundTask<AgentToolResult<SubagentDetails>>(signal, onUpdate) : undefined;
				const foregroundWait = foregroundOwner?.takeWait();
				const executionSignal = params.background ? authoritySignal : foregroundOwner ? AbortSignal.any([authoritySignal, foregroundOwner.signal]) : foregroundSignal;
				const publish = params.background ? undefined : foregroundOwner ? foregroundOwner.publish : onUpdate;
				// Execution closures must not retain the original foreground observer after handoff.
				onUpdate = undefined;
				if (foregroundOwner) foreground.set(ownedTasks[0].id, { owner: foregroundOwner, policy: delegatedPolicies[0], workspace: trustedWorkspace, signal: executionSignal, agentScope, toolCallId, progress });
				const runManaged = async (index: number, task: string, step: number | undefined, update: OnUpdateCallback | undefined, details: (results: SingleResult[]) => SubagentDetails): Promise<SingleResult> => {
					const record = ownedTasks[index];
					const childSignal = AbortSignal.any([executionSignal, record.controller!.signal]);
					try {
						task = formatAssignment(params.chain?.[index] ?? params.tasks?.[index] ?? params, task);
						const result = await scheduler.run(childSignal, async () => {
							const policy = delegatedPolicies[index];
							policy.assertCurrent();
							tasks.start(record);
							const identity = params.checkpoint || continuation ? fs.statSync(policy.canonicalCwd, { bigint: true }) : undefined;
							if (continuation && (continuation.device !== String(identity!.dev) || continuation.inode !== String(identity!.ino))) throw new Error("Checkpoint workspace identity changed while queued.");
							const checkpoint: TaskCheckpoint | undefined = params.checkpoint || continuation ? {
								version: 1, id: record.id, agent: record.agent, cwd: policy.canonicalCwd, device: String(identity!.dev), inode: String(identity!.ino),
								turns: continuation?.turns ?? 0, updatedAt: Date.now(), pending: continuation?.pending ?? false,
								messages: continuation ? [...continuation.messages] : [{ role: "user", content: `Task: ${task}`, timestamp: Date.now() }],
							} : undefined;
							const control = new SubagentControl(tasks, checkpoint, continuation?.messages, continuation?.pending,
								continuation ? { role: "user", content: `Task: ${task}`, timestamp: Date.now() } : undefined);
							if (checkpoint) controls.set(record.id, control);
							try { return await runSingleAgent(policy, agents, requestedAgentNames[index], task, step, childSignal, update, details, executions.get(requestedAgentNames[index]), control, progress?.details.results[index], taskRegistration.captureSubagentUsage?.()); }
							catch (error) {
								if (error instanceof SubagentProcessCleanupError || error instanceof Error && error.cause instanceof SubagentProcessCleanupError) {
									// Latch before the scheduler releases this slot to queued work.
									cleanupFailure ??= capText(error.message, 4096); scheduler.dispose(); tasks.cancelAll();
								}
								throw error;
							}
							finally { controls.delete(record.id); control.dispose(); }
						});
						if (childSignal.aborted) record.controller?.abort();
						tasks.finish(record, getResultOutput(result), isFailedResult(result));
						return result;
					} catch (error) {
						const message = capText(error instanceof Error ? error.message : String(error), 4096);
						const row = progress?.details.results[index];
						if (row) { row.exitCode = 1; row.errorMessage = "Subagent failed"; row.completedAt = Date.now(); }
						if (childSignal.aborted) record.controller?.abort();
						tasks.finish(record, message, true);
						return { agent: record.agent, agentSource: "unknown", task: "", exitCode: 1, messages: EMPTY_MESSAGES, stderr: "", usage: EMPTY_USAGE, errorMessage: message, startedAt: record.startedAt, completedAt: record.completedAt, step };
					} finally { reservation.completed(); }
				};
				const runTasks = async (): Promise<AgentToolResult<SubagentDetails>> => {
					try {
						return await executePreparedBatch({ params, agents, executions, runManaged, makeDetails, publish, executionSignal });
					} finally {
						for (const record of ownedTasks) {
							if (record.completedAt === undefined) {
								record.controller?.abort();
								tasks.finish(record, "Task did not run because its chain or session ended.", true);
							}
						}
						executions.clear();
						if (progress) {
							for (const row of progress.details.results) if (row.exitCode === -1) { row.exitCode = 1; row.errorMessage = "Task did not complete"; row.completedAt = Date.now(); }
							progress.close(); liveProgress.delete(toolCallId); progress = undefined;
						}
						if (foregroundOwner) foreground.delete(ownedTasks[0].id);
						reservation.release();
					}
				};
				const operation = runTasks();
				pending.add(operation);
				pending.delete(preparing); finishPreparation!(); preparing = undefined; finishPreparation = undefined;
				if (foregroundOwner) {
					const complete = (result?: AgentToolResult<SubagentDetails>, error?: unknown, failed = false): void => {
						pending.delete(operation);
						if (failed) foregroundOwner.fail(error); else foregroundOwner.complete(result!);
						if (!foregroundOwner.background || closed || authoritySignal.aborted) return;
						try { sendTaskCompletion(pi, "subagent", ownedTasks, toolCallId); }
						catch { /* Session teardown can invalidate delivery after child cleanup. */ }
					};
					void operation.then(result => complete(result), error => complete(undefined, error, true));
					return foregroundWait!;
				}
				if (params.background) {
					const complete = () => {
						pending.delete(operation);
						if (closed || authoritySignal.aborted) return;
						sendTaskCompletion(pi, "subagent", ownedTasks, toolCallId);
					};
					void operation.then(complete, complete).catch(() => { /* Session teardown can race notification delivery. */ });
					let text = `Background subagents accepted. ${BACKGROUND_SUBAGENT_GUIDANCE}\n`;
					for (const task of ownedTasks) text += `${taskStatus(task)}\n`;
					return { content: [{ type: "text", text }], details: { mode: hasChain ? "chain" : hasTasks ? "parallel" : "single", agentScope, projectAgentsDir: null, results: [], backgroundCount: ownedTasks.length } };
				}
				try { return await operation; }
				finally { pending.delete(operation); }
			} catch (error) {
				progress?.close(); liveProgress.delete(toolCallId); progress = undefined;
				reservation.release();
				throw error;
			}
			} finally {
				if (preparing) { pending.delete(preparing); finishPreparation!(); }
				preparing = undefined; finishPreparation = undefined;
			}
		},

		renderCall(args, theme, context) {
			const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			let mode = "single";
			let count = 1;
			if (args.chain && args.chain.length > 0) {
				mode = "chain";
				count = args.chain.length;
			} else if (args.tasks && args.tasks.length > 0) {
				mode = "parallel";
				count = args.tasks.length;
			}
			let text = theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", mode);
			if (count > 1) text += theme.fg("muted", ` (${count})`);
			component.setText(text);
			return component;
		},

		renderResult: borrowResultInputs(function (result, _options, theme, context) {
			const component = context.lastComponent instanceof SubagentStatusText
				? context.lastComponent
				: new SubagentStatusText("", 0, 0);
			const state = context.state as SubagentRenderState;
			const incoming = result.details as SubagentDetails | undefined;
			if (incoming?.backgroundCount) {
				state.latestDetails = undefined;
				state.live = undefined;
				state.finalErrorDetails = undefined;
				component.setText(theme.fg("muted", `${incoming.backgroundCount} background task(s) accepted · /tasks`));
				return component;
			}
			const live = liveProgress.get(context.toolCallId) ?? state.live;
			// Final receipts may intentionally omit unstarted chain steps after a checkpoint handoff.
			const details = !context.isPartial && incoming ? incoming
				: live?.details ?? (incoming && incoming.results.length > 0 ? incoming : state.latestDetails ?? state.finalErrorDetails);
			state.finalErrorDetails = !context.isPartial && !incoming ? details : undefined;
			state.latestDetails = details;
			state.live = context.isPartial && live && !live.closed ? live : undefined;
			if (!details || details.results.length === 0) {
				component.setText(theme.fg("error", "✗ subagent failed"));
				return component;
			}

			if (context.isPartial && tasks.activity?.changed && !_options.expanded) {
				component.setText(theme.fg("muted", "子代理进度见输入框上方"), state);
				return component;
			}
			const counts = resultStateCounts(
				details.results,
				state.counts ?? (state.counts = { waiting: 0, running: 0, succeeded: 0, failed: 0 }),
			);
			component.setStatus(details, counts, theme, context.isPartial, tasks.activity?.changed ? undefined : context.refreshResult ?? context.invalidate, state, live);
			return component;
		}),
	}));
}
