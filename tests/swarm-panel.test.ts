import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import ts from "typescript";
import { stripTerminalSequences } from "@super-pi/tui";
import { SwarmPanel } from "../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts";
import { alphaSession, alphaModelRuntime } from "./helpers/alpha-session.ts";

test("native Swarm panel yields to approvals and releases 32 overlays and frames on a live team", async t => {
	let calls = 0;
	const runtime = alphaModelRuntime(() => { calls++; throw Error("unexpected provider request"); });
	const f = await alphaSession({ runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const mode = f.internal;
	const submit = mode.defaultEditor.onSubmit;
	const open = submit("/swarm");
	await tick();
	assert.match(mode.extensionSelector.render(100).join("\n"), /开启团队/);
	mode.extensionSelector.handleInput("\r");
	await open;
	const team = f.session.interactiveSwarm!;
	assert.ok(team);
	const before = mode.chatContainer.children.length;
	const original = mode.renderer.showOverlay.bind(mode.renderer);
	let mounted: SwarmPanel | undefined;
	mode.renderer.showOverlay = (panel: unknown, options: unknown) => {
		if (panel instanceof SwarmPanel) mounted = panel;
		return original(panel, options);
	};
	const refs: WeakRef<object>[] = [];
	async function cycle(action: string) {
		const pending = submit(action === "approval" ? "/swarm ui" : "/swarm");
		for (let i = 0; i < 50 && !mounted; i++) await tick();
		assert.ok(mounted, mode.chatContainer.render(110).join("\n"));
		const panel = mounted;
		mounted = undefined;
		const frame = panel.render(100);
		refs.push(new WeakRef(panel), new WeakRef(frame));
		assert.match(stripTerminalSequences(frame.join("\n")), /暂无成员/);
		if (action === "approval") {
			const approval = mode.showExtensionSelector("Approve", ["Allow", "Deny"], { kind: "permission", details: "approval-details" });
			await tick();
			assert.match(mode.extensionSelector.render(80).join("\n"), /approval-details/);
			mode.extensionSelector.handleInput("\x1b");
			assert.equal(await approval, undefined);
		} else if (action === "stop") await f.session.stopSwarm();
		else panel.handleInput("\x1b");
		await pending;
		assert.deepEqual(panel.render(100), []);
		assert.equal(mode.activeExtensionCustomCancel, undefined);
		assert.equal(mode.infoPanelCancel, undefined);
		assert.equal(mode.chatContainer.children.length, before);
	}
	for (let i = 0; i < 32; i++) await cycle(i % 4 ? "escape" : "approval");
	assert.equal(f.session.interactiveSwarm, team);
	if (globalThis.gc) {
		for (let i = 0; i < 6; i++) { await tick(); globalThis.gc(); }
		assert.equal(refs.filter(ref => ref.deref()).length, 0);
	}
	await cycle("stop");
	assert.equal(calls, 0);
	assert.equal(f.session.interactiveSwarm, undefined);
});

test("Swarm panel render paths keep callbacks, promises and wrappers out of frames", () => {
	const path = "../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts";
	const code = readFileSync(new URL(path, import.meta.url), "utf8");
	const source = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
	const methods = new Set(["members", "render", "label", "plain", "fit", "summary", "refresh"]);
	let arrays = 0;
	function inspect(node: ts.Node) {
		assert.ok(!ts.isFunctionLike(node) && !ts.isObjectLiteralExpression(node) && !ts.isNewExpression(node)
			&& !ts.isAwaitExpression(node) && !ts.isSpreadElement(node), node.getText(source));
		if (ts.isArrayLiteralExpression(node)) arrays++;
		ts.forEachChild(node, inspect);
	}
	function visit(node: ts.Node) {
		if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.body && node.name && methods.delete(node.name.getText(source))) {
			inspect(node.body);
			assert.doesNotMatch(node.body.getText(source), /\.(?:map|filter|reduce|flatMap|sort|bind)\(|Array\.from|setInterval|setTimeout/);
		} else ts.forEachChild(node, visit);
	}
	visit(source);
	assert.equal(methods.size, 0);
	assert.equal(arrays, 1, "only the viewport on a cache miss");
	assert.doesNotMatch(code, /setInterval\(|setTimeout\(|\.read\(|\.reveal\(/);
});
