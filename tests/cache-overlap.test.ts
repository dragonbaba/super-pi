import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import type { AssistantMessage } from "@super-pi/ai";
import { Container } from "@super-pi/tui";
import { AgentSession } from "../packages/coding-agent/src/core/agent-session.ts";
import { collectCacheOverlapEstimates, computeCacheOverlapTotals, detectCacheOverlapEstimate } from "../packages/coding-agent/src/core/cache-stats.ts";
import { SessionManager, type SessionEntry } from "../packages/coding-agent/src/core/session-manager.ts";
import { formatAstraModeUsage } from "../packages/coding-agent/src/core/astra-mode-usage.ts";
import { codexFullRequestNotice, getCacheTurnProfile, latestCodexRequestSummary } from "../packages/coding-agent/src/core/cache-turn-profile.ts";
import { InteractiveMode } from "../packages/coding-agent/src/modes/interactive/interactive-mode.ts";
import { BUILTIN_SLASH_COMMANDS } from "../packages/coding-agent/src/core/slash-commands.ts";
import { alphaSession } from "./helpers/alpha-session.ts";
import { FooterComponent } from "../packages/coding-agent/src/modes/interactive/components/footer.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

initTheme("dark");
function message(input: number, cacheRead = 0, cacheWrite = 0): AssistantMessage {
	return { role: "assistant", content: [], provider: "fixture", model: "model", api: "openai-responses", timestamp: 1,
		stopReason: "stop", usage: { input, cacheRead, cacheWrite, output: 0, totalTokens: input + cacheRead + cacheWrite,
			cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 } } };
}
function entries(...messages: AssistantMessage[]): SessionEntry[] {
	return messages.map((message, i) => ({ type: "message", message, id: String(i), parentId: i ? String(i - 1) : null, timestamp: "fixture" }));
}
const bound = (value: number) => ({ uncachedOverlapUpperBound: value });

test("follow-up percentiles use normalized reported usage and adjacent input lengths on the current route", () => {
	const items = entries(message(9000), message(2000, 8000, 100), message(1500, 8000), message(3000, 7500));
	assert.deepEqual(getCacheTurnProfile(items), { count: 3, uncachedMedian: 2100, uncachedP95: 3000, growthMedian: 1000 });
	assert.equal(getCacheTurnProfile(entries(message(9000), message(9100))), undefined);
	const changed = { ...message(1500, 8000), responseModel: "new-deployment" };
	assert.equal(getCacheTurnProfile([...items, ...entries(changed)]), undefined);
	const suffix = entries(changed, { ...changed, usage: message(150, 8000, 50).usage });
	for (const boundary of ["model_change", "compaction", "branch_summary"]) {
		assert.deepEqual(getCacheTurnProfile([...items, { type: boundary } as SessionEntry, ...suffix]),
			{ count: 1, uncachedMedian: 200, uncachedP95: 200, growthMedian: -1300 });
	}
	assert.equal(getCacheTurnProfile([...items, ...entries({ ...changed, stopReason: "aborted" })]), undefined);
});

test("same-length unrelated prompts have only a length bound, with no invented cost or cause", () => {
	const prior = message(0, 40_000), current = message(40_000);
	prior.content = [{ type: "text", text: "old topic" }];
	current.content = [{ type: "text", text: "unrelated topic" }];
	current.timestamp = prior.timestamp + 86_400_000;
	current.usage.cost.input = current.usage.cost.total = 10;
	assert.deepEqual(detectCacheOverlapEstimate(entries(prior), current), bound(40_000));
	assert.deepEqual(computeCacheOverlapTotals(entries(prior, current)), { ...bound(40_000), estimatedTurns: 1 });
});

test("cached tokens outside the shared content cannot reduce its uncached upper bound", () => {
	// A prior 10k prompt and a new 30k prompt can share all 10k uncached tokens,
	// while 20k unrelated tokens are cached. min(lengths)-cacheRead would be negative.
	assert.deepEqual(detectCacheOverlapEstimate(entries(message(10_000)), message(10_000, 20_000)), bound(10_000));
	assert.deepEqual(detectCacheOverlapEstimate(entries(message(50_000)), message(20_000, 10_000)), bound(20_000));
});

test("first, unreported, full-hit and small-bound turns produce no estimate", () => {
	assert.equal(detectCacheOverlapEstimate([], message(40_000, 1000)), undefined);
	assert.equal(detectCacheOverlapEstimate(entries(message(40_000)), message(40_000)), undefined);
	assert.equal(detectCacheOverlapEstimate(entries(message(0, 40_000)), message(0, 50_000)), undefined);
	assert.equal(detectCacheOverlapEstimate(entries(message(0, 40_000)), message(1024, 40_000)), undefined);
});

test("read-only and cache-write reports retain their normalized prompt volume", () => {
	assert.deepEqual(detectCacheOverlapEstimate(entries(message(0, 40_000)), message(40_000)), bound(40_000));
	assert.deepEqual(detectCacheOverlapEstimate(entries(message(30_000)), message(1000, 1000, 25_000)), bound(26_000));
	assert.deepEqual(detectCacheOverlapEstimate(entries(message(0, 0, 30_000)), message(10_000, 20_000)), bound(10_000));
});

test("provider/model/API boundaries do not inherit earlier cache activity", () => {
	for (const field of ["provider", "model", "api"] as const) {
		const foreign = message(40_000);
		Object.assign(foreign, { [field]: "other" });
		assert.equal(detectCacheOverlapEstimate(entries(message(0, 40_000)), foreign), undefined);
		assert.equal(detectCacheOverlapEstimate(entries(message(0, 40_000), foreign), { ...foreign }), undefined);
	}
});

test("zero, invalid usage and failed responses cut the comparison segment", () => {
	const invalid = [message(0), message(NaN), message(Infinity), message(-1), message(1, -1), message(1, 0, NaN),
		{ ...message(40_000), stopReason: "error" as const }, { ...message(40_000), stopReason: "aborted" as const }];
	for (const current of invalid) {
		const history = entries(message(0, 40_000));
		assert.equal(detectCacheOverlapEstimate(history, current), undefined);
		assert.equal(detectCacheOverlapEstimate([...history, ...entries(current)], message(40_000)), undefined);
	}
});

test("only the current branch response supplies persisted Codex request diagnostics", () => {
	const trace = { adapterBuild: "a".repeat(64), transport: "websocket-full", instructions: "top-level", history: "changed", firstChangedItem: 7 } as const;
	const assistant = { ...message(500), api: "openai-codex-responses", codexRequestTrace: trace } as const;
	assert.match(latestCodexRequestSummary(entries(assistant))!, /history changed at input item 7, adapter a{16}$/);
	assert.equal(latestCodexRequestSummary(entries(assistant, message(600))), undefined);
	assert.equal(latestCodexRequestSummary([...entries(assistant), { type: "compaction" } as SessionEntry]), undefined);
	assert.equal(latestCodexRequestSummary(entries({ ...assistant, codexRequestTrace: { ...trace, adapterBuild: "\\x1b[31m" } })), undefined);
});

test("compaction and branch summaries reset bounds; tools leave valid observations intact", () => {
	for (const type of ["compaction", "branch_summary"] as const) {
		assert.equal(detectCacheOverlapEstimate([...entries(message(0, 40_000)), { type } as SessionEntry], message(40_000)), undefined);
	}
	const history = entries(message(0, 40_000));
	history.push({ type: "message", message: { role: "toolResult" } } as SessionEntry);
	assert.deepEqual(detectCacheOverlapEstimate(history, message(40_000)), bound(40_000));
});

test("live, rebuild and totals agree by response identity and do not retain previous calls", () => {
	const messages = [message(0, 40_000), message(40_000), message(10_000, 30_000), message(0), message(40_000)];
	const history = entries(...messages), estimates = collectCacheOverlapEstimates(history);
	for (let i = 0; i < messages.length; i++) assert.deepEqual(detectCacheOverlapEstimate(history.slice(0, i), messages[i]!), estimates.get(messages[i]!));
	assert.equal(estimates.get({ ...messages[1]! }), undefined);
	assert.deepEqual(computeCacheOverlapTotals(history), { ...bound(50_000), estimatedTurns: 2 });
	assert.deepEqual(computeCacheOverlapTotals([]), { ...bound(0), estimatedTurns: 0 });
});

function uiFixture(messages: AssistantMessage[]) {
	const manager = SessionManager.inMemory(process.cwd());
	for (const item of messages) manager.appendMessage(item);
	const session = { sessionManager: manager, state: { model: { id: "model", provider: "fixture", contextWindow: 100_000 } },
		settingsManager: { getShowCacheMissNotices() { return true; } },
		getContextUsage() { return undefined; }, modelRuntime: { isUsingSubscription() { return false; } },
		getSkillUsage() { return { discovered: 3, baseVisible: 2, expandedBlocks: 1, readCalls: 4, bodyPreviews: 2 }; },
		getSessionStats() { return AgentSession.prototype.getSessionStats.call(this as unknown as AgentSession); } };
	const chat = new Container();
	const mode = Object.assign(Object.create(InteractiveMode.prototype), { runtimeHost: { session }, chatContainer: chat,
		ui: { requestRender() {} } }) as any;
	const footer = new FooterComponent(session as any, { getGitBranch() {}, getAvailableProviderCount() { return 1; },
		getExtensionStatuses() { return new Map(); } } as any);
	return { manager, mode, chat, footer };
}
function plain(chat: Container): string { return chat.render(200).join("\n").replace(/\x1b\[[0-9;]*m/g, ""); }

test("session-status opens current statistics and replaces the old built-in", async t => {
	assert.ok(BUILTIN_SLASH_COMMANDS.some(command => command.name === "session-status"));
	assert.ok(!BUILTIN_SLASH_COMMANDS.some(command => command.name === "session"));
	const f = await alphaSession();
	t.after(() => f.release());
	await f.mode.init();
	const show = t.mock.method(f.internal, "handleSessionCommand", async () => {});
	await f.internal.defaultEditor.onSubmit("/session-status");
	assert.equal(show.mock.callCount(), 1);
});

test("an incoming question or permission request dismisses statistics and keeps its own answer", async () => {
	for (const kind of ["question", "permission"]) {
		const { mode, chat, footer } = uiFixture([]);
		try {
			let hides = 0;
			mode.editor = { getText: () => "" };
			mode.ui.terminal = { rows: 24, columns: 88 };
			mode.ui.showOverlay = () => ({ hide() { hides++; } });
			const stats = mode.handleSessionCommand();
			await Promise.resolve();
			const answer = mode.showExtensionSelector("Continue?", ["Yes", "No"], { kind, details: "Scope" }, kind);
			assert.ok(mode.extensionSelector, "the incoming dialog must open");
			await stats;
			assert.equal(hides, 1);
			await mode.handleSessionCommand();
			const dialog = mode.extensionSelector;
			dialog.render(88);
			dialog.handleInput("\x1b[B");
			dialog.render(88);
			dialog.handleInput("\r");
			assert.equal(await answer, "No");
			assert.equal(hides, 2);
			assert.equal(chat.children.length, 0);
		} finally { footer.dispose(); }
	}
});

test("Astra mode report groups actual parent steps by branch, preserving incomplete timing and usage", async () => {
	const base: AssistantMessage = { ...message(20, 10), api: "openai-codex-responses", provider: "openai-codex",
		model: "gpt-6.3-astra", providerThinkingLevel: "xhigh", durationMs: 1234 };
	const persistent = { ...base, providerThinkingLevel: "disabled", codexPersistentDeadline: 2000 };
	const ultra = { ...base, codexUltraDelegation: true };
	const delegated: AssistantMessage = { ...ultra, stopReason: "toolUse", content: [
		{ type: "toolCall", id: "one", name: "subagent", arguments: { tasks: [{}, {}] } },
		{ type: "toolCall", id: "two", name: "subagent_tasks", arguments: {} },
	] };
	assert.match(formatAstraModeUsage(entries(delegated, ultra)), /available on 2 of 2 steps · subagent calls requested 1/);
	const other = { ...base, codexUltraDelegation: false, durationMs: undefined,
		usage: { ...message(40).usage, cacheReadReported: false } };
	assert.equal(formatAstraModeUsage(entries(base, { ...persistent, stopReason: "aborted" },
		{ ...ultra, provider: "fixture" }, { ...ultra, stopReason: "error" })), "");
	const { manager, mode, footer } = uiFixture([base, persistent, ultra, other]);
	try {
		const leaf = manager.getLeafId()!;
		manager.appendMessage(persistent);
		manager.branch(leaf);
		let panel: { render(width: number): string[]; handleInput(data: string): void } | undefined;
		mode.editor = { getText: () => "" };
		mode.ui.terminal = { rows: 60, columns: 120 };
		mode.ui.showOverlay = (component: typeof panel) => { panel = component; return { hide() {} }; };
		const closed = mode.handleSessionCommand();
		await Promise.resolve();
		assert.ok(panel);
		const output = panel.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
		panel.handleInput("\x1b");
		await closed;
		assert.match(output, /∞ Persistent · 1 step · response time 1\.2s/);
		assert.match(output, /Ultra · 2 steps · response time 1\.2s \(1 timed\)/);
		assert.match(output, /Input 70 · cached 10 \(1 reported\) · output 0/);
		assert.match(output, /Delegation available on 1 of 2 steps/);
		assert.match(output, /subagent calls requested 0/);
	} finally { footer.dispose(); }
});

test("session overlay shows weighted rates and closes on Escape without adding transcript rows", async () => {
	const { manager, mode, chat, footer } = uiFixture([message(0, 10_000)]);
	try {
		const current = message(90_000);
		mode.maybeShowCacheMissNotice(current);
		assert.equal(chat.children.length, 0, "10k bound is below optional notice threshold");
		manager.appendMessage(current);
		let panel: { render(width: number): string[]; handleInput(data: string): void } | undefined;
		mode.editor = { getText: () => "" };
		mode.ui.terminal = { rows: 48, columns: 88 };
		mode.ui.showOverlay = (component: typeof panel) => {
			panel = component;
			return { hide() { panel = undefined; } };
		};
		const closed = mode.handleSessionCommand();
		await Promise.resolve();
		assert.ok(panel);
		const original = panel.render(88).join("\n");
		try {
			initTheme("light", false);
			(panel as any).invalidate();
			const changed = panel.render(88).join("\n");
			assert.notEqual(changed.split("File:")[0], original.split("File:")[0]);
		} finally { initTheme("dark", false); }
		const output = panel.render(88).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
		panel.handleInput("\x1b");
		await closed;
		assert.equal(panel, undefined);
		assert.equal(chat.children.length, 0);
		assert.match(output, /Cached: 10,000 \(10\.0%\)/);
		assert.match(output, /Base prompt: 2 of 3 skills listed/);
		assert.match(output, /Expanded skill blocks: 1/);
		assert.match(output, /Successful read calls: 4, body previews: 2/);
		assert.match(output, /Current branch, same-route follow-ups: 1/);
		assert.match(output, /Uncached input \(tokens\): median 90,000, p95 90,000/);
		assert.match(output, /Net prompt growth \(tokens\): median 80,000/);
		assert.match(output, /Uncached overlap upper bound: 10,000 tokens \(1 turn; repeated content unverified\)/);
		assert.doesNotMatch(output, /re-billed|miss|idle|expired|\$/i);
		assert.match(footer.render(200).join("\n"), /CH0\.0%/, "footer remains the latest turn, not cumulative ratio");
		chat.clear();
		mode.maybeShowCacheMissNotice(message(90_000));
		assert.match(plain(chat), /Recorded prompt usage: 90,000 tokens; cache read: 0 \(0\.0%\)/);
		assert.match(plain(chat), /Length-only overlap bound: up to 90k tokens/);
		const liveNotice = plain(chat);
		manager.appendMessage(message(90_000));
		Object.assign(mode, { pendingTools: new Map(), clearToolResultDiscoveries() {}, finalizeReadToolGroup() {},
			clearDeferredReadArtifacts() {}, addMessageToChat() {}, renderer: { resetTextSelection() {} } });
		chat.clear();
		mode.renderSessionEntries(manager.getEntries());
		assert.equal(plain(chat), liveNotice, "actual rebuild uses the same response-bound estimate and text");
		chat.clear();
		mode.settingsManager.getShowCacheMissNotices = () => false;
		manager.getEntries = () => { throw new Error("disabled notices must not scan"); };
		mode.maybeShowCacheMissNotice(message(90_000));
		assert.equal(chat.children.length, 0);
	} finally { chat.clear(); footer.dispose(); }
});

test("large zero-cache observations display recorded counts without diagnosing a cause", () => {
	const prior = message(1167, 249472), current = message(251063);
	const { mode, chat, footer } = uiFixture([prior]);
	try {
		mode.maybeShowCacheMissNotice(current);
		const text = plain(chat);
		assert.match(text, /Recorded prompt usage: 251,063 tokens; cache read: 0 \(0\.0%\)/);
		assert.match(text, /Length-only overlap bound: up to 251k/);
		assert.match(text, /Token counts do not establish shared content or a cache-miss cause/);
		assert.doesNotMatch(text, /cache cause unknown|expired|re-billed/);
	} finally { chat.clear(); footer.dispose(); }
});

test("a full Codex request reports the observed rotation separately from cache attribution", () => {
	const prior = message(500, 144000), current = message(138241, 7424);
	prior.api = current.api = "openai-codex-responses";
	const trace = current.codexRequestTrace = { adapterBuild: "source", transport: "websocket-full", instructions: "top-level",
		history: "compaction", fullReason: "connection-age-limit", previousConnectionAgeMs: 3600123 };
	const { mode, chat, footer } = uiFixture([prior]);
	mode.runtimeHost.session.getPrefixObservation = () => ({ comparisonState: "available", diagnostic: { reasonCode: "PREVIOUS_RESPONSE_MODE_CHANGED" } });
	try {
		mode.maybeShowCacheMissNotice(current);
		const notice = plain(chat).replace(/\s+/g, " ");
		assert.match(notice, /145,665 tokens; cache read: 7,424 \(5\.1%\)/);
		assert.match(notice, /PREVIOUS_RESPONSE_MODE_CHANGED; this is not a server diagnosis/);
		assert.match(notice, /full input after the WebSocket reached its local age limit \(3600s\)/);
		assert.match(latestCodexRequestSummary(entries(current))!, /history compaction \(connection-age-limit\) \(3600s\)/);
		assert.equal(codexFullRequestNotice({ ...current, api: "openai-responses" }), "");
		assert.equal(codexFullRequestNotice({ ...current, codexRequestTrace: { ...trace, transport: "websocket-delta" } }), "");
		Object.assign(trace, { previousConnectionAgeMs: "secret" });
		assert.doesNotMatch(codexFullRequestNotice(current), /secret|NaN/);
		assert.doesNotMatch(latestCodexRequestSummary(entries(current))!, /secret|NaN/);
		Object.assign(trace, { fullReason: "secret" });
		assert.equal(codexFullRequestNotice(current), "");
	} finally { chat.clear(); footer.dispose(); }
});

test("notice uses only response-bound client drift and never treats it as server attribution", () => {
	const current = message(251063);
	const { mode, chat, footer } = uiFixture([message(1167, 249472)]);
	let inspected: AssistantMessage | undefined;
	mode.runtimeHost.session.getPrefixObservation = (response: AssistantMessage) => {
		inspected = response;
		return response === current ? { comparisonState: "available", diagnostic: { reasonCode: "TOOL_SCHEMA_CHANGED" } } : undefined;
	};
	try {
		mode.maybeShowCacheMissNotice(current);
		assert.equal(inspected, current);
		assert.match(plain(chat), /Observed client request\s+change: TOOL_SCHEMA_CHANGED; this is not a server diagnosis/);
		chat.clear();
		mode.maybeShowCacheMissNotice({ ...current });
		assert.doesNotMatch(plain(chat), /TOOL_SCHEMA_CHANGED/);
	} finally { chat.clear(); footer.dispose(); }
});

test("cache estimation adds no closures, regex, promises or controllers; live identity is bounded", () => {
	const source = ts.createSourceFile("cache-stats.ts", readFileSync(new URL("../packages/coding-agent/src/core/cache-stats.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
	let maps = 0, weakRefs = 0, objects = 0;
	function visit(node: ts.Node): void {
		assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node) || node.kind === ts.SyntaxKind.RegularExpressionLiteral, false);
		if (ts.isNewExpression(node)) {
			const name = node.expression.getText(source);
			assert.ok(name === "Map" || name === "WeakRef");
			if (name === "Map") maps++; else weakRefs++;
		}
		if (ts.isObjectLiteralExpression(node)) objects++;
		ts.forEachChild(node, visit);
	}
	visit(source);
	assert.equal(maps, 1, "one existing transient Map remains for explicit rebuilds");
	assert.equal(weakRefs, 1, "only the latest preview response identity is retained weakly");
	assert.equal(objects, 4, "estimate, previous state, totals and scan return only");
});

test("notice formatting introduces no event owners, history scans or retained observation objects", () => {
	const source = ts.createSourceFile("interactive-mode.ts", readFileSync(new URL("../packages/coding-agent/src/modes/interactive/interactive-mode.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
	let found = false, displayOwners = 0;
	function inspect(node: ts.Node): void {
		assert.ok(!ts.isArrowFunction(node) && !ts.isFunctionExpression(node) && !ts.isObjectLiteralExpression(node) && !ts.isArrayLiteralExpression(node));
		if (ts.isNewExpression(node)) { assert.ok(["Spacer", "Text"].includes(node.expression.getText(source))); displayOwners++; }
		if (ts.isCallExpression(node)) assert.doesNotMatch(node.expression.getText(source), /getEntries|getBranch|\.bind|\.then|\.catch|\.finally/);
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) assert.ok(!ts.isPropertyAccessExpression(node.left), "observations are not retained on the UI owner");
		ts.forEachChild(node, inspect);
	}
	function find(node: ts.Node): void {
		if (ts.isMethodDeclaration(node) && node.name.getText(source) === "addCacheOverlapNotice") { found = true; inspect(node.body!); }
		ts.forEachChild(node, find);
	}
	find(source); assert.equal(found, true); assert.equal(displayOwners, 2, "only the existing transcript Spacer and Text owners");
});

test("an unreported Codex cache meter removes the prior footer rate without creating a miss notice", () => {
  const first = message(80_000);
  first.usage.cacheReadReported = true;
  const { manager, mode, chat, footer } = uiFixture([first]);
  try {
    assert.match(footer.render(200).join("\n"), /CH0\.0%/);
    manager.appendMessage(message(100, 79_000));
    const unknown = message(81_000);
    unknown.usage.cacheReadReported = false;
    mode.maybeShowCacheMissNotice(unknown);
    manager.appendMessage(unknown);
    assert.match(footer.render(200).join("\n"), /CH n\/a/);
    assert.equal(chat.children.length, 0);
    assert.equal(mode.session.getSessionStats().tokens.cacheUnreportedInput, 81_000);
    assert.equal(getCacheTurnProfile(manager.getBranch()), undefined);
  } finally { footer.dispose(); }
});
