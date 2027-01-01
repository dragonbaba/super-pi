import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const SOURCE_PATH = "packages/coding-agent/src/core/tool-result-presentation.ts";
const AGENT_SESSION_SOURCE_PATH = "packages/coding-agent/src/core/agent-session.ts";
const SDK_SOURCE_PATH = "packages/coding-agent/src/core/sdk.ts";
const BENCHMARK_SOURCE_PATH = "scripts/bench/tool-result-budgeted-model-view.ts";
const PACKAGE_JSON_PATH = "package.json";

test("presentation core forbids large-result hot-path allocation regressions", () => {
	const source = readFileSync(SOURCE_PATH, "utf8");
	const ast = ts.createSourceFile(SOURCE_PATH, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	let arrows = 0;
	let functionExpressions = 0;
	let promiseConstructions = 0;
	let abortControllerConstructions = 0;
	let mapConstructions = 0;
	let setConstructions = 0;
	let objectSpreadAssignments = 0;
	let forbiddenCalls = 0;
	const forbiddenMethods = new Set(["split", "map", "filter", "flatMap", "join", "slice"]);

	function visit(node: ts.Node): void {
		if (ts.isArrowFunction(node)) arrows++;
		if (ts.isFunctionExpression(node)) functionExpressions++;
		if (ts.isSpreadAssignment(node)) objectSpreadAssignments++;
		if (ts.isNewExpression(node)) {
			const name = node.expression.getText(ast);
			if (name === "Promise") promiseConstructions++;
			if (name === "AbortController") abortControllerConstructions++;
			if (name === "Map") mapConstructions++;
			if (name === "Set" || name === "WeakMap" || name === "WeakSet") setConstructions++;
		}
		if (ts.isCallExpression(node)) {
			const expression = node.expression;
			if (ts.isPropertyAccessExpression(expression) && forbiddenMethods.has(expression.name.text)) forbiddenCalls++;
			const name = expression.getText(ast);
			if (
				name === "Array.from" ||
				name === "Buffer.from" ||
				name === "JSON.stringify" ||
				name === "String"
			) forbiddenCalls++;
		}
		ts.forEachChild(node, visit);
	}
	visit(ast);
	assert.equal(arrows, 0, "sourceInvariantArrowFunctions");
	assert.equal(functionExpressions, 0, "sourceInvariantFunctionExpressions");
	assert.equal(promiseConstructions, 0, "sourceInvariantPromiseConstructions");
	assert.equal(abortControllerConstructions, 0, "sourceInvariantAbortControllerConstructions");
	assert.equal(mapConstructions, 1, "sourceInvariantOneSessionLocalProjectionRecordMap");
	assert.equal(setConstructions, 0, "sourceInvariantSetOrGlobalWeakMapConstructions");
	assert.equal(objectSpreadAssignments, 0, "sourceInvariantObjectSpreadAssignments");
	assert.equal(forbiddenCalls, 0, "sourceInvariantFullStringCopiesOrLineArrays");
	assert.equal(source.includes("new String"), false);
	assert.equal(source.includes("ObjectPool"), false);
	assert.equal(source.includes("new Map<string, ProjectionRecord>()"), true);
	assert.equal(source.includes("globalThis"), false, "sourceInvariantNoGlobalProjectionRegistry");
	assert.equal(source.includes("validatedMessages: WeakRef<object>"), true);
	assert.equal(source.includes("validatedMessages === messages"), false);
	assert.equal(source.includes("new Uint32Array(MAX_TERMINAL_SEQUENCE_INTERVALS * 3)"), true);
	assert.equal(source.includes("startsWith(NOTICE_PREFIX + CURSOR_PREFIX)"), false, "sourceInvariantNoUserNoticeTextDiscovery");
	assert.equal(source.includes("Promise.all"), false);
	assert.equal(source.includes("...modelContent"), false);
	assert.equal(source.includes("comparePositions({"), false, "sourceInvariantPerBlockPositionObjects");
});

test("AgentSession isolates the session event and pairs release with a stable owner", () => {
	const source = readFileSync(AGENT_SESSION_SOURCE_PATH, "utf8");
	assert.equal(source.includes("const presentationOwner = this._toolResultPresentation;"), true);
	assert.equal(source.includes("const sessionEvent: Extract<AgentSessionEvent, { type: \"message_end\" }>"), true);
	assert.equal(source.includes("message: event.message"), true);
	assert.equal(source.includes("this._emit(sessionEvent);"), true);
	assert.equal(source.includes("presentationOwner.release();"), true);
	assert.equal(source.includes("this._toolResultPresentation.release()"), false);
	assert.equal(source.includes("Object.assign(event"), false);
	assert.equal(source.includes("Object.defineProperty(event"), false);
	assert.equal(source.includes("event.toolResultPresentation ="), false);
	assert.equal(source.includes("presentationOwner.create(event.message.content, event.message.toolCallId, undefined, event.message.toolName)"), true);
	assert.equal(source.includes("return owner.readArtifact(id, this.agent.state.messages);"), true);
	// Both compaction paths share the reset. Check ordering at each caller
	// instead of counting textual copies of the cleanup expression.
	const ast = ts.createSourceFile(AGENT_SESSION_SOURCE_PATH, source, ts.ScriptTarget.Latest, true);
	const session = ast.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === "AgentSession");
	assert.ok(session && ts.isClassDeclaration(session));
	const members = session.members;
	function assertOrder(method: string, ...steps: string[]): void {
		const declaration = members.find(member => ts.isMethodDeclaration(member) && member.name.getText(ast) === method);
		assert.ok(declaration && ts.isMethodDeclaration(declaration) && declaration.body, method);
		const body = declaration.body.getText(ast);
		let offset = 0;
		for (const step of steps) {
			const index = body.indexOf(step, offset);
			assert.ok(index >= 0, `${method} must call ${step} in order`);
			offset = index + step.length;
		}
	}
	for (const method of ["_compact", "_runAutoCompaction"])
		assertOrder(method, "this.sessionManager.appendCompaction(", "this._restoreSavedCompaction(", 'type: "session_compact"');
	const clear = "this._toolResultPresentation?.clearProjectionRecords()";
	assertOrder("_restoreSavedCompaction", "this.sessionManager.buildContextMessages()", clear, "this._installCompactedMessages(");
	assertOrder("navigateTree", "this.sessionManager.buildSessionContext()", clear, "this.agent.state.messages = sessionContext.messages");
});

test("SDK binds projection to full source before applying image policy without exposing UI sidecars", () => {
	const source = readFileSync(SDK_SOURCE_PATH, "utf8");
	assert.equal(source.includes("session.projectToolResultMessagesForModel("), true);
	const session = readFileSync("packages/coding-agent/src/core/agent-session.ts", "utf8");
	assert.equal(session.includes("owner.projectMessagesForModel(messages, imagePolicy, systemPrompt, tools, contextWindow, maxOutputTokens, requestPlanning, undefined, undefined, toolCalling, minimumOutputTokens)"), true);
	assert.equal(session.includes("owner.projectMessagesForModel(messages, imagePolicy, systemPrompt, tools, contextWindow, maxOutputTokens, requestPlanning, sources, this._codemode, toolCalling, minimumOutputTokens)"), true);
	assert.equal(source.includes("const images = summaryImages ?? session.requestImages;"), true);
	assert.equal(source.includes("blockImages ? replaceBlockedImages : imageBudget ? images.apply : undefined"), true);
	assert.equal(source.includes("replaceBlockedImagesInMessages(projected)"), true);
	assert.equal(source.includes("images.applyMessages(projected)"), true);
	assert.equal(source.includes("enforcePostImagePolicyBudgets"), false);
	assert.equal(source.includes("projectMessagesForModel(imageFiltered)"), false);
	assert.equal(source.includes("toolResultPresentationOwner,"), true);
	assert.equal(source.includes("uiContent"), false);
	assert.equal(source.includes("toolResultPresentation:"), false);
});

test("budgeted model-view benchmark retains the Candidate Gate fixtures and lifecycle evidence", () => {
	const source = readFileSync(BENCHMARK_SOURCE_PATH, "utf8");
	assert.match(source, /const WARMUP_RUNS = 5;/);
	assert.match(source, /const MEASURED_RUNS = 20;/);
	assert.match(source, /samplingInterval: 1024/);
	assert.match(source, /"tiny"/);
	assert.match(source, /"64-kib"/);
	assert.match(source, /"1-mib"/);
	assert.match(source, /"10-mib"/);
	assert.match(source, /"multi-block"/);
	assert.match(source, /"text-plus-image"/);
	assert.match(source, /"ansi-grapheme-adversarial"/);
	assert.match(source, /measureProduction\(inspector, productionRoot, "absent"\)/);
	assert.match(source, /measureProduction\(inspector, productionRoot, "disabled"\)/);
	assert.match(source, /measureProduction\(inspector, productionRoot, "enabled"\)/);
	assert.match(source, /new WeakRef\(presentation\)/);
	assert.match(source, /new WeakRef\(presentation\.modelContent as object\)/);
	assert.match(source, /new WeakRef\(presentation\.uiContent as object\)/);
	assert.match(source, /\[measureParallelScopes\(2\), measureParallelScopes\(4\), measureParallelScopes\(8\)\]/);
	assert.match(source, /measureHistoricalProjection\(inspector, 1\)/);
	assert.match(source, /measureHistoricalProjection\(inspector, 10\)/);
	assert.match(source, /measureHistoricalProjection\(inspector, 100\)/);
	assert.match(source, /measureHistoricalProjection\(inspector, 129\)/);
	assert.match(source, /measureHistoricalProjection\(inspector, 256\)/);
	assert.match(source, /measureRetainedCodeCapacity\(inspector\)/);
	assert.match(source, /measureBlockImagePolicy\(inspector, productionRoot\)/);
	assert.match(source, /providerCursorWidensOmittedSource: providerCursor !== cursor/);
	assert.match(source, /providerCursorAcceptedAgainstPersistedSource: providerCursorContinuation\.content\.length > 0/);
	assert.match(source, /providerContinuationWithinBudget: providerCursorContinuation\.estimatedTokens <= 256/);
	assert.match(source, /measureContinuationChain\(inspector\)/);
	assert.match(source, /measureEvictedContinuation\(inspector\)/);
	assert.match(source, /measureResumedHistoryLookup\(\)/);
	assert.match(source, /"ansi-prefix-1-mib"/);
	assert.match(source, /"ansi-prefix-10-mib"/);
	assert.match(source, /"ansi-small-block-plus-10-mib"/);
	assert.match(source, /"dense-ansi-log"/);
	assert.match(source, /"cjk-1-mib-utf8"/);
	assert.match(source, /"cjk-10-mib-utf8"/);
	assert.match(source, /"combining-256"/);
	assert.match(source, /"zwj-flag-keycap-tag"/);
	assert.match(source, /retainedSourceOuterArrayWeakReferences/);
	assert.match(source, /retainedValidationMessagesOuterArrayWeakReferences/);
	assert.match(source, /retainedProviderCloneMessagesOuterArrayWeakReferences/);
	assert.match(source, /retainedProviderCloneSourceOuterArrayWeakReferences/);
	assert.match(source, /measureArtifactLifecycle\(\)/);
	assert.match(source, /retainedArtifactDescriptorWeakReferences/);
	assert.match(source, /retainedArtifactReadWeakReferences/);
	assert.match(source, /secondReadRecordHits/);
	assert.match(source, /entriesAfterProviderClone/);
	assert.match(source, /entriesAfterValidatedBind/);
	assert.match(source, /secondContinuationRecordHits/);
	assert.match(source, /heapUsedDelta/);
	assert.match(source, /externalDelta/);
	assert.match(source, /arrayBuffersDelta/);
	assert.doesNotMatch(source, /sourceInvariant\w*:\s*0\b/);
});

test("budgeted model-view benchmark command and output stamp the exact measured revision", () => {
	const packageJson = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8")) as {
		scripts?: Record<string, string>;
	};
	assert.equal(
		packageJson.scripts?.["bench:tool-result-budgeted-model-view"],
		"node --expose-gc --experimental-strip-types ./scripts/bench/tool-result-budgeted-model-view.ts",
	);
	const source = readFileSync(BENCHMARK_SOURCE_PATH, "utf8");
	assert.match(source, /schemaVersion: 1/);
	assert.match(source, /benchmark: "tool-result-budgeted-model-view"/);
	assert.match(source, /commit: git\(\["rev-parse", "HEAD"\]\)/);
	assert.match(source, /branch: git\(\["branch", "--show-current"\]\)/);
	assert.match(source, /worktree: git\(\["rev-parse", "--show-toplevel"\]\)/);
	assert.match(source, /worktreeStatus: git\(\["status", "--short"\]\)/);
	assert.match(source, /heapProfilerSamplingIntervalBytes: 1024/);
	assert.match(source, /terminalBoundaryScaling/);
	assert.match(source, /graphemeBoundaryScaling/);
	assert.match(source, /parallelScopes/);
	assert.match(source, /artifactLifecycle/);
	assert.match(source, /lifecycle/);
	assert.doesNotMatch(source, /sourceInvariants:/);
});
