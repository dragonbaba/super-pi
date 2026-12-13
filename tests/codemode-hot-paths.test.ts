import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { PRELUDE_SOURCE } from "../packages/codemode/src/runtime/prelude-source.ts";

test("shared child diagnostics create no callbacks, regexes, promises or full JSON copies", () => {
  const source = readFileSync("packages/coding-agent/src/core/codemode-failure.ts", "utf8");
  const ast = ts.createSourceFile("codemode-failure.ts", source, ts.ScriptTarget.Latest, true);
  function audit(node: ts.Node): void {
    assert.ok(!ts.isArrowFunction(node) && !ts.isFunctionExpression(node) && !ts.isAwaitExpression(node));
    assert.notEqual(node.kind, ts.SyntaxKind.RegularExpressionLiteral);
    if (ts.isNewExpression(node)) assert.doesNotMatch(node.expression.getText(ast), /^(Promise|AbortController|Map|Set)$/);
    if (ts.isCallExpression(node)) assert.doesNotMatch(node.expression.getText(ast), /\.(?:then|catch|finally|map|filter|reduce|stringify)$/);
    ts.forEachChild(node, audit);
  }
  audit(ast);
});

test("raw capture hashes existing write buffers without adding per-chunk callback or Promise factories", () => {
	const source = readFileSync("packages/coding-agent/src/core/tools/output-accumulator.ts", "utf8");
	const ast = ts.createSourceFile("output-accumulator.ts", source, ts.ScriptTarget.Latest, true);
	const expected = new Set(["append", "writeTempData", "appendDecodedData", "appendDecodedText", "getSnapshotText"]);
	let checked = 0;
	function audit(node: ts.Node): void {
		assert.ok(!ts.isArrowFunction(node) && !ts.isFunctionExpression(node) && !ts.isAwaitExpression(node));
		if (ts.isNewExpression(node)) assert.doesNotMatch(node.expression.getText(ast), /^(Promise|AbortController)$/);
		if (ts.isCallExpression(node)) assert.doesNotMatch(node.expression.getText(ast), /\.(?:then|catch|finally|map|filter|reduce|stringify)$/);
		ts.forEachChild(node, audit);
	}
	function visit(node: ts.Node): void {
		if (ts.isMethodDeclaration(node) && expected.has(node.name.getText(ast))) { checked++; audit(node.body!); }
		else ts.forEachChild(node, visit);
	}
	visit(ast); assert.equal(checked, expected.size);
});

test("explicit store inspection reuses JSON lengths with no value parsing or per-key callback factories", () => {
	const source = ts.createSourceFile("codemode-prelude.js", PRELUDE_SOURCE, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	let inspected = 0;
	function audit(node: ts.Node): void {
		assert.ok(!ts.isArrowFunction(node) && !ts.isFunctionExpression(node) && !ts.isAwaitExpression(node));
		if (ts.isNewExpression(node)) {
			assert.ok(["TypeError", "RangeError"].includes(node.expression.getText(source)) && ts.isThrowStatement(node.parent), "only invalid inspection arguments allocate errors");
		}
		assert.notEqual(node.kind, ts.SyntaxKind.RegularExpressionLiteral);
		if (ts.isCallExpression(node)) assert.doesNotMatch(node.expression.getText(source), /^(?:parse|stringify|load)$|\.(?:parse|stringify|map|filter|slice|entries)$/);
		ts.forEachChild(node, audit);
	}
	function find(node: ts.Node): void {
		if (ts.isFunctionDeclaration(node) && node.name?.text === "storeInfo") { inspected++; audit(node.body!); }
		else ts.forEachChild(node, find);
	}
	find(source);
	assert.equal(inspected, 1);
});

test("rejection provenance owns bounded VM errors and releases primitive host metadata",()=>{
  const worker=readFileSync("packages/codemode/src/runtime/worker.ts","utf8");
  assert.match(worker,/onUnhandledRejection\(_promise: JSValueHandle, reason: JSValueHandle, handled: boolean\)/);
  assert.match(worker,/if \(origins\) \{ origins\.clear\(\); origins = undefined; \}/);
  assert.ok(worker.indexOf("origins.clear()")<worker.indexOf("vm.dispose()"));
  assert.doesNotMatch(worker,/_promise\.(?:dup|dump|toString)/);
  const prelude=readFileSync("packages/codemode/src/runtime/prelude-source.ts","utf8");
  assert.match(prelude,/bridge\("rejection", id, error\)/);
  assert.match(prelude,/\(rejectedErrors \?\?= new Map\(\)\)\.set\(id, error\)/);
  assert.doesNotMatch(prelude,/Promise\.prototype\.(?:then|catch|finally)\s*=/);
});

test("Worker reuse and explicit catalog reads add no callbacks or async factories", () => {
	const targets = new Map([
		// Explicit directory reads own their result arrays/entries, never per-output callbacks or caches.
		["packages/coding-agent/src/core/agent-session.ts", new Set(["getAllTools", "getActiveToolNames", "getToolCatalog"])],
		["packages/coding-agent/src/core/execution-boundary.ts", new Set(["getToolSelectionMode"])],
		["packages/plan-mode/src/plan-mode.ts", new Set(["toolSelectionMode"])],
		["packages/tool-classification/src/index.ts", new Set(["readToolCatalog"])],
		["packages/mcp-bridge/src/bridge.js", new Set(["searchTools"])],
		["packages/mcp-bridge/src/index.js", new Set(["syncRemoteTools"])],
		["packages/codemode/src/runtime/worker.ts", new Set(["post", "drain", "deliver", "onMessage", "fireTimer", "deliverTimer"])],
		["packages/codemode/src/runtime/host.ts", new Set(["post", "handleMessage", "pauseClock", "resumeClock", "onTimeout"])],
		["packages/codemode/src/runtime/worker-pool.ts", new Set(["release", "onExit"])],
	]);
	// main/captureMemory/bridge/API scope initialize a VM; start/finish/acquire/retire
	// own script or Worker lifecycle callbacks. None runs once per tool/progress update.
	for (const [path, names] of targets) {
		const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
		const found = new Set<string>();
		function audit(node: ts.Node): void {
			assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isAwaitExpression(node), false, node.getText(source));
			if (ts.isNewExpression(node)) assert.equal(["Promise", "AbortController", "MessageChannel"].includes(node.expression.getText(source)), false);
			if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) assert.equal(["then", "catch", "finally", "bind", "map", "filter"].includes(node.expression.name.text), false);
			ts.forEachChild(node, audit);
		}
		function visit(node: ts.Node): void {
			if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && names.has(node.name.getText(source)) && node.body) {
				found.add(node.name.getText(source)); audit(node.body);
			} else if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && names.has(node.name.getText(source)) && node.initializer && ts.isArrowFunction(node.initializer)) {
				found.add(node.name.getText(source)); audit(node.initializer.body);
			} else if (ts.isBinaryExpression(node) && names.has(node.left.getText(source)) && ts.isArrowFunction(node.right)) {
				found.add(node.left.getText(source)); audit(node.right.body);
			} else ts.forEachChild(node, visit);
		}
		visit(source); assert.deepEqual(found, names);
	}
});

test("post-authorization validation dispatch has no per-call factory or async boundary", () => {
  const source = ts.createSourceFile("agent-loop.ts", readFileSync("packages/agent/src/agent-loop.ts", "utf8"), ts.ScriptTarget.Latest, true);
  let found = 0;
  function audit(node: ts.Node): void {
    assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isNewExpression(node)
      || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isAwaitExpression(node)
      || node.kind === ts.SyntaxKind.RegularExpressionLiteral, false, node.getText(source));
    if (ts.isCallExpression(node)) assert.equal(["String", "RegExp", "Promise", "AbortController"].includes(node.expression.getText(source)), false);
    ts.forEachChild(node, audit);
  }
  function find(node: ts.Node): void {
    if (ts.isIfStatement(node) && node.expression.getText(source) === "prepared.tool.validateInput") {
      found++; audit(node.thenStatement);
    } else ts.forEachChild(node, find);
  }
  find(source); assert.equal(found, 1);
});

test("Codemode tree progress, timer and leaf refresh reuse owners without hot factories", () => {
	const targets = new Map([
		// Policy construction is a bounded startup allocation; matching a catalog name is not.
		["packages/coding-agent/src/core/tool-selection.ts", new Set(["matchesToolPattern", "excludes", "adds", "allows", "explicitlyAdds"])],
		["packages/tool-classification/src/index.ts", new Set(["planOwnsToolSelection"])],
		["packages/chrome-devtools/src/active-tool-policy.ts", new Set(["planModeOwnsActiveTools"])],
		["packages/coding-agent/src/modes/interactive/components/codemode-tree.ts", new Set(["boundedPreview", "shellStatus", "projectFailure", "updateChild", "refresh", "refreshHeader", "tick"])],
		["packages/coding-agent/src/core/codemode-display.ts", new Set(["codemodeFailureReason"])],
		["packages/coding-agent/src/modes/interactive/components/tool-execution.ts", new Set(["startNestedTool", "updateNestedTool"])],
		["packages/coding-agent/src/core/codemode.ts", new Set(["requiredReadBlocks", "readSurvived", "recordToolResultProjection", "recordProjection"])],
	]);
	for (const [path, names] of targets) {
		const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
		const found = new Set<string>();
		function audit(node: ts.Node): void {
			assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node), false, node.getText(source));
			if (ts.isNewExpression(node)) assert.fail(node.getText(source));
			if (ts.isCallExpression(node)) {
				assert.equal(["String", "RegExp", "Promise", "AbortController"].includes(node.expression.getText(source)), false);
				if (ts.isPropertyAccessExpression(node.expression)) assert.equal(["bind", "then", "catch", "finally", "map", "filter", "flatMap"].includes(node.expression.name.text), false);
			}
			ts.forEachChild(node, audit);
		}
		function visit(node: ts.Node): void {
			if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && names.has(node.name.getText(source)) && node.body) {
				found.add(node.name.getText(source)); audit(node.body);
			} else if (ts.isPropertyDeclaration(node) && names.has(node.name.getText(source)) && node.initializer && ts.isArrowFunction(node.initializer)) {
				// Exactly one stable callback per tree lifetime; audit the entire recurring body.
				found.add(node.name.getText(source)); audit(node.initializer.body);
			} else ts.forEachChild(node, visit);
		}
		visit(source); assert.deepEqual(found, names);
	}
});

test("nested dispatch lookup, scheduling and progress adapter have no per-update factories", () => {
	const methods = new Set(["getTools", "findTool", "isCurrentTool", "pump"]);
	const found = new Set<string>();
	function audit(node: ts.Node, source: ts.SourceFile): void {
		assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node), false, node.getText(source));
		assert.equal(ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node), false, node.getText(source));
		if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
			assert.equal(["String", "RegExp", "Promise", "AbortController", "Map", "Set"].includes(node.expression.getText(source)), false, node.getText(source));
			if (ts.isPropertyAccessExpression(node.expression)) assert.equal(["bind", "then", "catch", "finally", "map", "filter", "slice"].includes(node.expression.name.text), false);
		}
		ts.forEachChild(node, child => audit(child, source));
	}
	const path = "packages/agent/src/nested-tool-dispatch.ts";
	const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
	let classifiers = 0;
	for (const statement of source.statements) if (ts.isFunctionDeclaration(statement) && statement.name?.text === "isConcurrentNestedRead" && statement.body) {
		classifiers++; audit(statement.body, source);
	}
	assert.equal(classifiers, 1);
	for (const statement of source.statements) if (ts.isClassDeclaration(statement)) {
		for (const member of statement.members) {
			if (!ts.isMethodDeclaration(member) || !member.body || !methods.has(member.name.getText(source))) continue;
			found.add(member.name.getText(source)); audit(member.body, source);
		}
	}
	assert.deepEqual(found, methods);
	const loop = ts.createSourceFile("loop.ts", readFileSync("packages/agent/src/agent-loop.ts", "utf8"), ts.ScriptTarget.Latest, true);
	let adapters = 0;
	function findAdapter(node: ts.Node): void {
		if (ts.isVariableDeclaration(node) && node.name.getText(loop) === "emitNested" && node.initializer && ts.isArrowFunction(node.initializer)) {
			adapters++; audit(node.initializer.body, loop);
		} else ts.forEachChild(node, findAdapter);
	}
	findAdapter(loop);
	assert.equal(adapters, 1);
});

test("Codemode bridge counters and bounded serialization reuse lifecycle callbacks", () => {
	for (const path of ["packages/codemode/src/runtime/protocol.ts", "packages/codemode/src/bounded-json.ts"]) {
		const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
		function audit(node: ts.Node): void {
			if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
				assert.equal(["String", "RegExp", "Promise", "AbortController"].includes(node.expression.getText(source)), false);
			}
			if (ts.isMethodDeclaration(node) && node.body) {
				function noFactories(child: ts.Node): void {
					assert.equal(ts.isArrowFunction(child) || ts.isFunctionExpression(child), false, child.getText(source));
					ts.forEachChild(child, noFactories);
				}
				noFactories(node.body);
			}
			ts.forEachChild(node, audit);
		}
		audit(source);
	}
});

test("BoundedJson constructor installs exactly one stable callback for its owner lifetime", () => {
	const path = "packages/codemode/src/bounded-json.ts";
	const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
	let callbacks = 0;
	function visit(node: ts.Node): void {
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
			callbacks++;
			assert.ok(ts.isBinaryExpression(node.parent));
			assert.equal(node.parent.left.getText(source), "this.count");
			assert.ok(ts.isExpressionStatement(node.parent.parent));
			assert.ok(ts.isBlock(node.parent.parent.parent));
			assert.ok(ts.isConstructorDeclaration(node.parent.parent.parent.parent));
		}
		ts.forEachChild(node, visit);
	}
	visit(source); assert.equal(callbacks, 1);
});

test("Codemode child completion tracks a count without per-call settlement closures", () => {
	const path = "packages/coding-agent/src/core/codemode.ts";
	const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
	let found = 0;
	function visit(node: ts.Node): void {
		assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node), false, node.getText(source));
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) assert.equal(["then", "catch", "finally", "bind"].includes(node.expression.name.text), false);
		ts.forEachChild(node, visit);
	}
	for (const statement of source.statements) if (ts.isClassDeclaration(statement)) for (const member of statement.members) {
		if (ts.isMethodDeclaration(member) && member.name.getText(source) === "invoke" && member.body) { found++; visit(member.body); }
	}
	assert.equal(found, 1);
});

test("Codemode output cap uses no nested callbacks, dynamic patterns or per-group containers", () => {
	const path = "packages/coding-agent/src/core/codemode-result.ts";
	const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
	let found = 0;
	function audit(node: ts.Node): void {
		assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node), false);
		if (ts.isNewExpression(node) || ts.isCallExpression(node)) assert.equal(["String", "RegExp", "Map", "Set", "Array", "Promise", "AbortController"].includes(node.expression.getText(source)), false);
		if (ts.isForStatement(node) || ts.isForOfStatement(node)) {
			function containers(child: ts.Node): void {
				assert.equal(ts.isArrayLiteralExpression(child) || ts.isSpreadAssignment(child) || ts.isNewExpression(child), false);
				ts.forEachChild(child, containers);
			}
			containers(node);
		}
		ts.forEachChild(node, audit);
	}
	for (const statement of source.statements) if (ts.isFunctionDeclaration(statement) && statement.name?.text === "capCodemodeOutput") { found++; audit(statement.body!); }
	assert.equal(found, 1);
});

test("MCP normalization and Codemode result delivery add no callback or promise factories", () => {
	let found = 0;
	for (const path of ["packages/mcp-bridge/src/result.js", "packages/coding-agent/src/core/codemode-result.ts",
		"packages/coding-agent/src/utils/local-media.mjs", "packages/coding-agent/src/core/tool-result-source.ts"]) {
		const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
		function audit(node: ts.Node): void {
			assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node), false, node.getText(source));
			if (ts.isNewExpression(node) || ts.isCallExpression(node)) assert.equal(["Promise", "AbortController", "String", "RegExp"].includes(node.expression.getText(source)), false);
			ts.forEachChild(node, audit);
		}
		for (const node of source.statements) if (ts.isFunctionDeclaration(node) &&
			["repeatsText", "convertMcpResult", "boundCodemodeResult", "appendText", "mcpAudio", "pcmAttachment", "waveStart",
				"waveChunk", "waveFormat", "waveEnd", "decodedBase64Bytes"].includes(node.name?.text ?? "")) {
			if (node.name?.text !== "boundCodemodeResult") assert.equal(node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false, false);
			found++; audit(node.body!);
		}
	}
	assert.equal(found, 11);
});

test("user-message render has no per-frame callbacks or pattern/string constructors", () => {
	const path = "packages/coding-agent/src/modes/interactive/components/user-message.ts";
	const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
	let found = 0;
	function audit(node: ts.Node): void {
		assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node), false);
		if (ts.isNewExpression(node) || ts.isCallExpression(node)) assert.equal(["String", "RegExp", "Promise"].includes(node.expression.getText(source)), false);
		ts.forEachChild(node, audit);
	}
	for (const statement of source.statements) if (ts.isClassDeclaration(statement)) for (const member of statement.members) {
		if (ts.isMethodDeclaration(member) && member.name.getText(source) === "render" && member.body) { found++; audit(member.body); }
	}
	assert.equal(found, 1);
});

test("browser routing event guards use stable callbacks and primitive state without per-event allocations", () => {
	const path = "packages/tool-classification/src/index.ts";
	const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
	const owner = source.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === "BrowserRoutingGuard");
	assert.ok(owner && ts.isClassDeclaration(owner));
	const found = new Set<string>();
	function audit(node: ts.Node): void {
		assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isAwaitExpression(node)
			|| ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)
			|| ts.isSpreadElement(node) || ts.isSpreadAssignment(node), false, node.getText(source));
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
			assert.equal(["then", "catch", "finally", "bind", "map", "filter", "slice", "stringify"].includes(node.expression.name.text), false);
		}
		ts.forEachChild(node, audit);
	}
	for (const member of owner.members) if (ts.isPropertyDeclaration(member) && member.initializer && ts.isArrowFunction(member.initializer)) {
		found.add(member.name.getText(source)); audit(member.initializer.body);
	}
	assert.deepEqual(found, new Set(["reset", "dispose", "observeSelection", "observeInput", "observeResult", "checkCall"]));
});

test("tool selection and prompt setup use a module comparator without callback or regex factories", () => {
	const path = "packages/coding-agent/src/core/agent-session.ts";
	const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
	const owner = source.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === "AgentSession");
	assert.ok(owner && ts.isClassDeclaration(owner));
	const names = new Set(["setActiveToolsByName", "_rebuildSystemPrompt"]);
	let methods = 0, namedSorts = 0;
	function audit(node: ts.Node): void {
		assert.equal(ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isAwaitExpression(node)
			|| node.kind === ts.SyntaxKind.RegularExpressionLiteral, false, node.getText(source));
		if (ts.isNewExpression(node)) assert.equal(["Promise", "AbortController", "RegExp"].includes(node.expression.getText(source)), false);
		if (ts.isCallExpression(node) && node.expression.getText(source) === "tools.sort") {
			namedSorts++; assert.equal(node.arguments[0]?.getText(source), "compareActiveToolNames");
		}
		ts.forEachChild(node, audit);
	}
	for (const member of owner.members) if (ts.isMethodDeclaration(member) && names.has(member.name.getText(source)) && member.body) {
		methods++; audit(member.body);
	}
	const comparator = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "compareActiveToolNames");
	assert.ok(comparator && ts.isFunctionDeclaration(comparator) && comparator.body);
	audit(comparator.body);
	assert.equal(methods, 2); assert.equal(namedSorts, 1);
});
