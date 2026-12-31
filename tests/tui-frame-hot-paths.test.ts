import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

interface MethodTarget {
	path: string;
	className: string;
	methodName: string;
}

const HOT_METHODS: readonly MethodTarget[] = [
	{ path: "packages/coding-agent/src/core/swarm/delivery-history.ts", className: "SwarmDeliveryHistory", methodName: "prepare" },
	{ path: "packages/coding-agent/src/core/swarm/delivery-history.ts", className: "SwarmDeliveryHistory", methodName: "saved" },
	{ path: "packages/coding-agent/src/core/swarm/board.ts", className: "Board", methodName: "releaseHold" },
	{ path: "packages/coding-agent/src/core/tasks/worker-activity.ts", className: "WorkerActivity", methodName: "forgetSettled" },
	{ path: "packages/coding-agent/src/core/tasks/worker-activity.ts", className: "WorkerActivity", methodName: "setCoverage" },
	{ path: "packages/coding-agent/src/modes/interactive/components/worker-dock.ts", className: "WorkerDock", methodName: "select" },
	{ path: "packages/coding-agent/src/modes/interactive/components/worker-dock.ts", className: "WorkerDock", methodName: "render" },
	{ path: "packages/coding-agent/src/core/swarm/board.ts", className: "Board", methodName: "refresh" },
	{ path: "packages/coding-agent/src/core/swarm/board.ts", className: "Board", methodName: "revealedPage" },
	{ path: "packages/coding-agent/src/core/swarm/wake.ts", className: "WakeGate", methodName: "retireMember" },
	{ path: "packages/coding-agent/src/core/swarm/wake.ts", className: "WakeGate", methodName: "acknowledge" },
	{ path: "packages/coding-agent/src/core/swarm/wake.ts", className: "WakeGate", methodName: "endShell" },
	{ path: "packages/coding-agent/src/modes/interactive/components/swarm-panel.ts", className: "SwarmPanel", methodName: "removed" },
	{ path: "packages/coding-agent/src/core/swarm/board.ts", className: "Board", methodName: "reported" },
	{ path: "packages/coding-agent/src/modes/interactive/components/swarm-panel.ts", className: "SwarmPanel", methodName: "expired" },
	{ path: "packages/coding-agent/src/core/swarm/board.ts", className: "Board", methodName: "project" },
	{ path: "packages/coding-agent/src/core/swarm/board.ts", className: "Board", methodName: "releaseVerification" },
	{ path: "packages/coding-agent/src/core/swarm/board.ts", className: "Board", methodName: "retire" },
	{ path: "packages/coding-agent/src/core/swarm/board.ts", className: "Board", methodName: "linkVerification" },
	{ path: "packages/coding-agent/src/core/swarm/verification-history.ts", className: "VerificationHistory", methodName: "blocksRepair" },
	{ path: "packages/coding-agent/src/core/swarm/coordination.ts", className: "SwarmCoordination", methodName: "accepted" },
	{ path: "packages/coding-agent/src/core/swarm/coordination.ts", className: "SwarmCoordination", methodName: "published" },
	{ path: "packages/coding-agent/src/core/swarm/coordination.ts", className: "SwarmCoordination", methodName: "compacted" },
	{ path: "packages/coding-agent/src/core/swarm/revisions.ts", className: "TaskRevisions", methodName: "issue" },
	{ path: "packages/coding-agent/src/core/swarm/observations.ts", className: "RssWindow", methodName: "sample" },
	{ path: "packages/coding-agent/src/core/swarm/observations.ts", className: "SwarmObservations", methodName: "#sample" },
	{ path: "packages/coding-agent/src/core/swarm/observations.ts", className: "SwarmObservations", methodName: "#issue" },
	{ path: "packages/coding-agent/src/core/swarm/team.ts", className: "SwarmTeam", methodName: "verificationIssue" },
	{ path: "packages/coding-agent/src/core/swarm/team.ts", className: "SwarmTeam", methodName: "criterionState" },
	{ path: "packages/coding-agent/src/core/swarm/observations.ts", className: "SwarmObservations", methodName: "coverage" },
	{ path: "packages/coding-agent/src/core/swarm/revisions.ts", className: "TaskRevisions", methodName: "requiredSource" },
	{ path: "packages/coding-agent/src/core/swarm/team.ts", className: "SwarmTeam", methodName: "reviewState" },
	{ path: "packages/coding-agent/src/core/swarm/board.ts", className: "Board", methodName: "readSubmission" },
	{ path: "packages/coding-agent/src/core/swarm/board.ts", className: "Board", methodName: "commit" },
	{ path: "packages/coding-agent/src/core/swarm/board.ts", className: "Board", methodName: "read" },
	{ path: "packages/coding-agent/src/modes/interactive/components/swarm-panel.ts", className: "SwarmPanel", methodName: "notice" },
	{ path: "packages/coding-agent/src/modes/interactive/components/swarm-panel.ts", className: "SwarmPanel", methodName: "refresh" },
	{ path: "packages/coding-agent/src/modes/interactive/components/swarm-panel.ts", className: "SwarmPanel", methodName: "render" },
	{ path: "packages/coding-agent/src/modes/interactive/components/swarm-panel.ts", className: "SwarmPanel", methodName: "members" },
	{ path: "packages/tui/src/tui-alt-screen.ts", className: "TuiAltScreen", methodName: "compositeBottomHint" },
	{ path: "packages/tui/src/tui-alt-screen.ts", className: "TuiAltScreen", methodName: "clearBottomHint" },
	{ path: "packages/tui/src/terminal.ts", className: "ProcessTerminal", methodName: "writeFrame" },
	{ path: "packages/tui/src/terminal.ts", className: "ProcessTerminal", methodName: "startFrameWrite" },
	{ path: "packages/tui/src/terminal-frame-queue.ts", className: "TerminalFrameQueue", methodName: "submit" },
	{ path: "packages/tui/src/terminal-frame-queue.ts", className: "TerminalFrameQueue", methodName: "start" },
	{ path: "packages/tui/src/terminal-frame-queue.ts", className: "TerminalFrameQueue", methodName: "finish" },
	{ path: "packages/tui/src/terminal-frame-queue.ts", className: "TerminalFrameQueue", methodName: "flush" },
	{ path: "packages/tui/src/tui.ts", className: "TuiBase", methodName: "writeTerminalFrame" },
	{ path: "packages/tui/src/tui.ts", className: "TuiBase", methodName: "requestRender" },
	{ path: "packages/tui/src/tui.ts", className: "TuiBase", methodName: "requestViewRender" },
	{ path: "packages/tui/src/tui.ts", className: "TuiBase", methodName: "requestImmediateRender" },
	{ path: "packages/tui/src/tui.ts", className: "TuiBase", methodName: "scheduleImmediateRender" },
	{ path: "packages/tui/src/tui.ts", className: "TuiBase", methodName: "onTerminalFrameQueueIdle" },
	{ path: "packages/tui/src/tui.ts", className: "TuiBase", methodName: "performRender" },
	{ path: "packages/tui/src/tui.ts", className: "TuiBase", methodName: "recordFrameCost" },
	{ path: "packages/tui/src/tui.ts", className: "TuiBase", methodName: "scheduleRender" },
	{ path: "packages/tui/src/tui.ts", className: "TuiBase", methodName: "compositeOverlays" },
	{ path: "packages/tui/src/tui.ts", className: "TuiBase", methodName: "resolveFakeCursorLine" },
	{ path: "packages/tui/src/components/viewport-container.ts", className: "ViewportContainer", methodName: "renderViewportTail" },
	{ path: "packages/tui/src/terminal.ts", className: "ProcessTerminal", methodName: "setProgress" },
	{ path: "packages/tui/src/terminal.ts", className: "ProcessTerminal", methodName: "startProgressWrite" },
	{ path: "packages/tui/src/terminal.ts", className: "ProcessTerminal", methodName: "setProgramStatus" },
	{ path: "packages/tui/src/terminal.ts", className: "ProcessTerminal", methodName: "encodeProgramStatus" },
	{ path: "packages/tui/src/terminal.ts", className: "ProcessTerminal", methodName: "writeProgramStatus" },
	{ path: "packages/tui/src/terminal.ts", className: "ProcessTerminal", methodName: "tryCompleteProgramStatusWrite" },
	{ path: "packages/tui/src/terminal.ts", className: "ProcessTerminal", methodName: "completeProgramStatusWrite" },
	{ path: "packages/coding-agent/src/modes/interactive/program-status-reporter.ts", className: "ProgramStatusReporter", methodName: "handleEvent" },
	{ path: "packages/coding-agent/src/modes/interactive/program-status-reporter.ts", className: "ProgramStatusReporter", methodName: "report" },
	{ path: "packages/coding-agent/src/core/agent-session.ts", className: "AgentSession", methodName: "_emit" },
] as const;

const LOW_FREQUENCY_ALLOCATION_EXEMPTIONS = [
	"TuiBase.awaitTerminalBoundary",
	"TuiBase.finishStopAfterFrames",
	"AgentSession._emitAgentEnd",
	"AgentSession._drainPendingCustomMessages", // One shared Promise owner per nonempty drain; never per progress event.
	"AgentSession._publishIdleIfReady", // One terminal event after run/drain lifecycle owners release.
	"InteractiveMode.requestExtensionShutdown", // One observed lifecycle operation per explicit request.
	"InteractiveMode.shutdownWhenIdle", // Joins shared idle ownership, never called per delta/progress.
] as const;

const RENDER_SUBMIT_METHODS: readonly MethodTarget[] = [
	{ path: "packages/tui/src/tui-alt-screen.ts", className: "TuiAltScreen", methodName: "doRender" },
] as const;

test("ProcessTerminal drainInput uses stable cycle callbacks without polling closures", () => {
	const path = "packages/tui/src/terminal.ts";
	const source = parse(path);
	const drainInput = methodNamed(source, "ProcessTerminal", "drainInput");
	const scheduleTimer = methodNamed(source, "ProcessTerminal", "scheduleDrainInputTimer");
	let inlineClosures = 0;
	let whileLoops = 0;
	let promiseExecutors = 0;
	let stablePromiseExecutors = 0;
	let inlineTimerCallbacks = 0;
	let stableTimerCallbacks = 0;
	let generationTimerArguments = 0;
	const inspect = (node: ts.Node): void => {
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) inlineClosures++;
		if (ts.isWhileStatement(node) || ts.isDoStatement(node)) whileLoops++;
		if (ts.isNewExpression(node) && node.expression.getText(source) === "Promise") {
			promiseExecutors++;
			if (node.arguments?.[0]?.getText(source) === "this.captureDrainInputResolve") stablePromiseExecutors++;
		}
		if (ts.isCallExpression(node) && node.expression.getText(source) === "setTimeout") {
			const callback = node.arguments[0];
			if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) inlineTimerCallbacks++;
			if (callback?.getText(source) === "this.onDrainInputTimer") stableTimerCallbacks++;
			if (node.arguments[2]?.getText(source) === "generation") generationTimerArguments++;
		}
		ts.forEachChild(node, inspect);
	};
	inspect(drainInput);
	inspect(scheduleTimer);
	assert.equal(inlineClosures, 0);
	assert.equal(whileLoops, 0);
	assert.equal(promiseExecutors, 1);
	assert.equal(stablePromiseExecutors, 1);
	assert.equal(inlineTimerCallbacks, 0);
	assert.equal(stableTimerCallbacks, 1);
	assert.equal(generationTimerArguments, 1);
	assert.doesNotMatch(drainInput.getText(source), /async\s+drainInput/);
	assert.doesNotMatch(drainInput.getText(source), /await\s+/);
	assert.match(drainInput.getText(source), /validateDrainDuration\("maxMs", maxMs\)/);
	assert.match(drainInput.getText(source), /validateDrainDuration\("idleMs", idleMs\)/);
	assert.match(drainInput.getText(source), /generation = \+\+this\.drainGeneration/);
	assert.doesNotMatch(`${drainInput.getText(source)}\n${scheduleTimer.getText(source)}`, /Date\.now\(\)/);
});

test("ProcessTerminal input setup and keyboard fragment scheduling use stable callbacks", () => {
	const path = "packages/tui/src/terminal.ts";
	const text = readFileSync(path, "utf8");
	const source = parse(path);
	const setup = methodNamed(source, "ProcessTerminal", "setupStdinBuffer");
	const schedule = methodNamed(source, "ProcessTerminal", "scheduleKeyboardProtocolNegotiationBufferFlush");
	let inlineClosures = 0;
	let inlineTimerCallbacks = 0;
	let stableTimerCallbacks = 0;
	const inspect = (node: ts.Node): void => {
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) inlineClosures++;
		if (ts.isCallExpression(node) && node.expression.getText(source) === "setTimeout") {
			const callback = node.arguments[0];
			if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) inlineTimerCallbacks++;
			if (callback?.getText(source) === "this.onKeyboardProtocolNegotiationBufferFlush") stableTimerCallbacks++;
		}
		ts.forEachChild(node, inspect);
	};
	inspect(setup);
	inspect(schedule);
	assert.equal(inlineClosures, 0);
	assert.equal(inlineTimerCallbacks, 0);
	assert.equal(stableTimerCallbacks, 1);
	assert.match(setup.getText(source), /this\.stdinBuffer\.on\("data", this\.onStdinBufferData\)/);
	assert.match(setup.getText(source), /this\.stdinBuffer\.on\("pasteStart", this\.onPasteStart\)/);
	assert.match(setup.getText(source), /this\.stdinBuffer\.on\("pasteIssue", this\.onPasteIssue\)/);
	assert.match(setup.getText(source), /this\.stdinBuffer\.on\("paste", this\.onStdinBufferPaste\)/);
	assert.doesNotMatch(text, /private writeLogPath\s*=\s*\(\(\)\s*=>/);
	assert.match(text, /private writeLogPath\s*=\s*resolveTerminalWriteLogPath\(\)/);
});

test("terminal lifecycle installs stable input and resize forwarding callbacks", () => {
	const terminalPath = "packages/tui/src/terminal.ts";
	const terminalSource = parse(terminalPath);
	const processStart = methodNamed(terminalSource, "ProcessTerminal", "start");
	const tuiPath = "packages/tui/src/tui.ts";
	const tuiSource = parse(tuiPath);
	const tuiStart = methodNamed(tuiSource, "TuiBase", "start");
	let inlineClosures = 0;
	const inspect = (node: ts.Node): void => {
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) inlineClosures++;
		ts.forEachChild(node, inspect);
	};
	inspect(processStart);
	inspect(tuiStart);
	assert.equal(inlineClosures, 0);
	assert.match(tuiStart.getText(tuiSource), /this\.terminal\.start\(this\.onTerminalInput, this\.onTerminalResize, this\.onTerminalPaste\)/);
	assert.doesNotMatch(tuiStart.getText(tuiSource), /this\.terminal\.start\(\s*\(/);
});

test("Windows VT restart reuses one lazily resolved native helper", () => {
	const terminalPath = "packages/tui/src/terminal.ts";
	const terminalText = readFileSync(terminalPath, "utf8");
	const terminalSource = parse(terminalPath);
	const enableWindows = methodNamed(terminalSource, "ProcessTerminal", "enableWindowsVTInput");
	const nativeText = readFileSync("packages/tui/src/native-modifiers.ts", "utf8");
	assert.equal(enableWindows.getText(terminalSource).match(/enableNativeWindowsVirtualTerminalInput\(\)/g)?.length, 1);
	assert.doesNotMatch(enableWindows.getText(terminalSource), /fileURLToPath|path\.join|candidates|createRequire|\[\s*path\./);
	assert.doesNotMatch(terminalText, /const candidates\s*=\s*\[/);
	assert.match(nativeText, /if \(nativeModifiersHelper !== undefined\) return nativeModifiersHelper \?\? undefined/);
	assert.doesNotMatch(nativeText, /const candidates\s*=\s*\[/);
});

function parse(path: string): ts.SourceFile {
	return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function methodNamed(source: ts.SourceFile, className: string, methodName: string): ts.MethodDeclaration {
	let result: ts.MethodDeclaration | undefined;
	function visit(node: ts.Node): void {
		if (
			ts.isClassDeclaration(node) &&
			node.name?.text === className
		) {
			for (const member of node.members) {
				if (ts.isMethodDeclaration(member) && member.name.getText(source) === methodName) result = member;
			}
		}
		if (!result) ts.forEachChild(node, visit);
	}
	visit(source);
	assert.ok(result, `${className}.${methodName} must exist`);
	return result;
}

function collectForbiddenHotNodes(method: ts.MethodDeclaration | ts.FunctionDeclaration, source: ts.SourceFile): string[] {
	const violations: string[] = [];
	function visit(node: ts.Node): void {
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
			violations.push(`inline closure at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
		}
		if (ts.isNewExpression(node) && node.expression.getText(source) === "Promise") {
			violations.push(`Promise executor at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
		}
		if (ts.isNewExpression(node) && node.expression.getText(source) === "AbortController") {
			violations.push(`AbortController at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
		}
		if (ts.isNewExpression(node) && node.expression.getText(source) === "String") {
			violations.push(`new String at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
		}
		if (
			ts.isNewExpression(node) &&
			(node.expression.getText(source) === "Set" || node.expression.getText(source) === "Map")
		) {
			violations.push(`${node.expression.getText(source)} at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
		}
		if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) {
			violations.push(`object/array spread at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
		}
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
			const call = node.expression.name.text;
			if (
				(call === "then" || call === "catch" || call === "finally") &&
				node.arguments.some((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument))
			) {
				violations.push(`inline ${call} chain at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
			}
			const owner = node.expression.expression.getText(source);
			if (
				(call === "setTimeout" || call === "nextTick") &&
				node.arguments.some((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument))
			) {
				violations.push(`inline ${call} callback at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
			}
			if (
				(owner === "Buffer" && call === "from") ||
				(owner === "JSON" && call === "stringify") ||
				((owner === "data" || owner === "frame") && call === "slice")
			) {
				violations.push(`${owner}.${call} at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
			}
		}
		if (ts.isCallExpression(node) && node.expression.getText(source) === "String") {
			const argument = node.arguments[0]?.getText(source);
			if (argument === "data" || argument === "frame") {
				violations.push(`String(${argument}) at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
			}
		}
		if (
			ts.isCallExpression(node) &&
			(node.expression.getText(source) === "setTimeout" || node.expression.getText(source) === "queueMicrotask") &&
			node.arguments.some((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument))
		) {
			violations.push(`inline ${node.expression.getText(source)} callback at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
		}
		if (ts.isTemplateExpression(node) && /\b(?:data|frame)\b/.test(node.getText(source))) {
			violations.push(`frame template at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
		}
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
			((node.left.getText(source) === '""' && /^(?:data|frame)$/.test(node.right.getText(source))) ||
				(node.right.getText(source) === '""' && /^(?:data|frame)$/.test(node.left.getText(source))))
		) {
			violations.push(`empty-string frame coercion at ${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
		}
		ts.forEachChild(node, visit);
	}
	if (method.body) visit(method.body);
	return violations;
}

test("board delivery serializes each letter once before metering and never serializes the page again", () => {
	const source = parse("packages/coding-agent/src/core/swarm/board.ts");
	const method = methodNamed(source, "Board", "prepareDelivery");
	const at = method.getStart(source) + method.getText(source).indexOf("JSON.stringify(letter)");
	assert.deepEqual(collectForbiddenHotNodes(method, source), [
		`JSON.stringify at ${source.getLineAndCharacterOfPosition(at).line + 1}`,
	]);
	assert.match(method.getText(source), /const json = JSON\.stringify\(letter\);\s+const bytes = Buffer\.byteLength\(json\);/);
});

test("terminal frame hot methods contain no per-frame closures, Promise executors, or AbortControllers", () => {
	for (const target of HOT_METHODS) {
		const source = parse(target.path);
		const method = methodNamed(source, target.className, target.methodName);
		assert.deepEqual(
			collectForbiddenHotNodes(method, source),
			[],
			`${target.className}.${target.methodName} must be allocation-stable`,
		);
	}
	const viewportSource = parse("packages/tui/src/components/viewport-container.ts");
	const imageLookup = viewportSource.statements.find(
		(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "findLeadingKittyImage",
	);
	assert.ok(imageLookup);
	assert.deepEqual(collectForbiddenHotNodes(imageLookup, viewportSource), []);
	assert.deepEqual(LOW_FREQUENCY_ALLOCATION_EXEMPTIONS, [
		"TuiBase.awaitTerminalBoundary",
		"TuiBase.finishStopAfterFrames",
		"AgentSession._emitAgentEnd",
		"AgentSession._drainPendingCustomMessages",
		"AgentSession._publishIdleIfReady",
		"InteractiveMode.requestExtensionShutdown",
		"InteractiveMode.shutdownWhenIdle",
	]);
});

test("stop-pending terminal input admission is an ordered primitive-only branch", () => {
	const source = parse("packages/tui/src/tui.ts");
	const method = methodNamed(source, "TuiBase", "handleTerminalInput");
	const statements = method.body?.statements;
	assert.ok(statements);
	assert.match(statements[0]!.getText(source), /^if \(this\.consumeOsc11BackgroundResponse\(data\)\)/);
	assert.match(statements[1]!.getText(source), /^if \(this\.consumeTerminalColorSchemeReport\(data\)\)/);
	const admissionGuard = statements[2]!;
	assert.equal(admissionGuard.getText(source), "if (this.stopping || this.stopped) {\n\t\t\treturn;\n\t\t}");

	const forbidden: string[] = [];
	function visit(node: ts.Node): void {
		if (
			ts.isArrowFunction(node) ||
			ts.isFunctionExpression(node) ||
			ts.isNewExpression(node) ||
			ts.isObjectLiteralExpression(node) ||
			ts.isArrayLiteralExpression(node) ||
			ts.isRegularExpressionLiteral(node) ||
			ts.isTemplateExpression(node)
		) {
			forbidden.push(ts.SyntaxKind[node.kind]);
		}
		ts.forEachChild(node, visit);
	}
	visit(admissionGuard);
	assert.deepEqual(forbidden, []);
	let listenerLoop: ts.ForOfStatement | undefined;
	function findListenerLoop(node: ts.Node): void {
		if (ts.isForOfStatement(node) && node.expression.getText(source) === "this.inputListeners") {
			listenerLoop = node;
			return;
		}
		ts.forEachChild(node, findListenerLoop);
	}
	const intercept = methodNamed(source, "TuiBase", "interceptInput");
	assert.equal(statements[3]?.getText(source), "const intercepted = this.interceptInput(data);");
	assert.equal(statements[4]?.getText(source), "if (intercepted === undefined) return;");
	assert.equal(statements[5]?.getText(source), "if (batchTarget && (intercepted !== data || batchTarget !== this.focusedComponent)) return;");
	visit(statements[5]!);
	assert.equal(statements[6]?.getText(source), "data = intercepted;");
	visit(intercept);
	assert.deepEqual(forbidden, []);
	findListenerLoop(intercept);
	assert.ok(listenerLoop);
	assert.ok(ts.isBlock(listenerLoop.statement));
	const listenerStatements = listenerLoop.statement.statements;
	assert.equal(listenerStatements[0]?.getText(source), "const result = listener(current);");
	const listenerAdmissionGuard = listenerStatements[1]!;
	assert.equal(
		listenerAdmissionGuard.getText(source),
		"if (this.stopping || this.stopped) {\n\t\t\t\t\treturn;\n\t\t\t\t}",
	);
	assert.match(listenerStatements[2]?.getText(source) ?? "", /^if \(result\?\.consume\)/);
	assert.match(listenerStatements[3]?.getText(source) ?? "", /^if \(result\?\.data !== undefined\)/);
	forbidden.length = 0;
	visit(listenerAdmissionGuard);
	assert.deepEqual(forbidden, []);

	const body = method.getText(source);
	assert.match(intercept.getText(source), /data = current;\s*}\s*if \(this\.stopping \|\| this\.stopped\) \{\s*return;\s*}/);
	assert.match(
		body,
		/focusedComponent\.handleInput\(data\);\s*if \(this\.stopping \|\| this\.stopped\) \{\s*return;\s*}\s*\/\/ Keyboard input/,
	);
});

test("stop and shutdown invalidate the lifecycle generation before releasing owners", () => {
	const source = parse("packages/coding-agent/src/modes/interactive/interactive-mode.ts");
	assert.equal(source.getText().includes("switchTuiMode"), false, "the interactive TUI has a single renderer");
	const stopMethod = methodNamed(source, "InteractiveMode", "stop");
	const stopBody = stopMethod.getText(source);
	const activeJoin = stopBody.indexOf("const activeOperation = this.stopOperation;");
	const initializationInvalidation = stopBody.indexOf("this.invalidateInitialization();");
	const lifecycleInvalidation = stopBody.indexOf("this.tuiLifecycleGeneration++;");
	assert.ok(activeJoin >= 0);
	assert.ok(initializationInvalidation > activeJoin);
	assert.ok(lifecycleInvalidation > initializationInvalidation);
	const shutdownEntry = methodNamed(source, "InteractiveMode", "shutdown").getText(source);
	assert.ok(shutdownEntry.indexOf("this.shutdownOperation = operation") < shutdownEntry.indexOf("this.performShutdown(options)"));
	const shutdownMethod = methodNamed(source, "InteractiveMode", "performShutdown");
	assert.match(
		shutdownMethod.getText(source),
		/this\.isShuttingDown = true;\s*this\.invalidateInitialization\(\);\s*this\.tuiLifecycleGeneration\+\+;/,
	);
});

test("terminal lifecycle entry points have primitive admission or post-stop ownership checks", () => {
	const source = parse("packages/coding-agent/src/modes/interactive/interactive-mode.ts");
	const sourceText = source.getText();
	const ctrlZ = methodNamed(source, "InteractiveMode", "handleCtrlZ").getText(source);
	const externalEditor = methodNamed(source, "InteractiveMode", "handleOpenExternalEditor").getText(source);
	const stopInteractive = methodNamed(source, "InteractiveMode", "stopInteractiveTui").getText(source);
	const stop = methodNamed(source, "InteractiveMode", "stop").getText(source);
	const performStop = methodNamed(source, "InteractiveMode", "performStop").getText(source);
	const shutdown = methodNamed(source, "InteractiveMode", "performShutdown").getText(source);

	const ctrlZStop = ctrlZ.indexOf("await this.ui.stop();");
	const externalEditorStop = externalEditor.indexOf("await this.ui.stop();");
	assert.ok(ctrlZStop > 0);
	assert.ok(externalEditorStop > 0);
	assert.doesNotMatch(ctrlZ.slice(0, ctrlZStop), /\bawait\b/);
	assert.doesNotMatch(externalEditor.slice(0, externalEditorStop), /\bawait\b/);
	assert.equal(sourceText.match(/this\.handleCtrlZ\(\)/g)?.length, 1);
	assert.equal(sourceText.match(/this\.handleOpenExternalEditor\(\)/g)?.length, 1);
	assert.match(sourceText, /defaultEditor\.onAction\("app\.suspend", this\.handleSuspendAction\)/);
	assert.match(sourceText, /defaultEditor\.onAction\("app\.editor\.external", this\.handleExternalEditorAction\)/);
	assert.match(stopInteractive, /await this\.ui\.dispose\(\{ preserveScreen: true \}\)/);
	assert.match(stop, /this\.invalidateInitialization\(\);\s*this\.tuiLifecycleGeneration\+\+;[\s\S]*this\.performStop\(\)/);
	assert.match(performStop, /await this\.stopInteractiveTui/);
	assert.match(shutdown, /this\.tuiLifecycleGeneration\+\+;[\s\S]*await this\.ui\.terminal\.drainInput/);
});

test("frame submit calls use primitive arguments and do not copy full frame strings", () => {
	const paths = [
		"packages/tui/src/tui-alt-screen.ts",
		"packages/tui/src/tui.ts",
	];
	for (const path of paths) {
		const source = parse(path);
		const violations: string[] = [];
		function visit(node: ts.Node): void {
			if (
				ts.isCallExpression(node) &&
				ts.isPropertyAccessExpression(node.expression) &&
				(node.expression.name.text === "writeTerminalFrame" || node.expression.name.text === "submit")
			) {
				for (const argument of node.arguments) {
					if (ts.isObjectLiteralExpression(argument) || ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) {
						violations.push(`${path}:${source.getLineAndCharacterOfPosition(argument.getStart(source)).line + 1}`);
					}
				}
			}
			ts.forEachChild(node, visit);
		}
		visit(source);
		assert.deepEqual(violations, [], `${path} frame submission must use primitive slots`);
	}

	const productionFrameSources = [
		readFileSync("packages/tui/src/terminal.ts", "utf8"),
		readFileSync("packages/tui/src/terminal-frame-queue.ts", "utf8"),
		readFileSync("packages/tui/src/tui.ts", "utf8"),
	].join("\n");
	assert.doesNotMatch(productionFrameSources, /writeFrame\(data,\s*\{\s*signal\s*\}\)/);
	assert.doesNotMatch(productionFrameSources, /new String\(|Buffer\.from\(frame|JSON\.stringify\(frame|String\(frame/);
});

test("fullscreen render-submit methods satisfy the complete frame hot-path contract", () => {
	for (const target of RENDER_SUBMIT_METHODS) {
		const source = parse(target.path);
		const method = methodNamed(source, target.className, target.methodName);
		assert.deepEqual(
			collectForbiddenHotNodes(method, source),
			[],
			`${target.className}.${target.methodName} must satisfy frame allocation and string gates`,
		);
	}
});

test("frame instrumentation exposes byte and capacity measurements", () => {
	const source = readFileSync("packages/tui/src/render-instrumentation.ts", "utf8");
	for (const field of [
		"frameStringsGenerated",
		"frameStringUtf8BytesGenerated",
		"maximumFrameUtf8Bytes",
		"activeFrameUtf8Bytes",
		"pendingFrameUtf8Bytes",
	]) {
		assert.match(source, new RegExp(`\\b${field}: number`), `${field} must be a numeric metric`);
	}
});

test("InteractiveMode built-in session delivery is synchronous on message and tool updates", () => {
	const source = readFileSync("packages/coding-agent/src/modes/interactive/interactive-mode.ts", "utf8");
	assert.doesNotMatch(source, /session\.subscribe\(async\s*\(/);
	assert.doesNotMatch(source, /private async handleEvent\(/);
	assert.doesNotMatch(source, /tool_execution_update[\s\S]{0,700}\{\s*\.\.\.event\.partialResult/);
	assert.match(source, /case "agent_end"[\s\S]{0,1400}return this\.[A-Za-z]+/);
});
