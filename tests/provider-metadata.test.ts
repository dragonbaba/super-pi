import assert from "node:assert/strict";
import test from "node:test";
import { authPromptDefaultIndex } from "../packages/ai/src/auth/helpers.ts";
import { openaiCodexOAuth } from "../packages/ai/src/auth/oauth/openai-codex.ts";
import { InteractiveMode } from "../packages/coding-agent/src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

test("Codex advertises its default before any browser or device flow starts", async () => {
	let selection: unknown;
	await assert.rejects(openaiCodexOAuth.login({
		signal: new AbortController().signal,
		notify() { assert.fail("unexpected auth event"); },
		async prompt(prompt) {
			selection = prompt;
			throw new Error("stop before login");
		},
	}), /stop before login/);
	assert.equal((selection as { default?: string }).default, "browser");
});

test("interactive login preselects a valid option id and still waits for a choice", async () => {
	initTheme("dark", false);
	const mode = Object.assign(Object.create(InteractiveMode.prototype), {
		editorContainer: { clear() {}, addChild() {} },
		ui: { setFocus() {}, requestRender() {} },
	});
	for (const [id, expected] of [["second", "second"], ["not-an-id", "first"], [undefined, "first"]]) {
		const choice = mode.showAuthSelect({}, {
			type: "select", message: "Login", default: id,
			options: [{ id: "first", label: "A" }, { id: "second", label: "B" }],
		});
		assert.ok(mode.activeAuthSelector);
		mode.activeAuthSelector.render(80);
		mode.activeAuthSelector.handleInput("\r");
		assert.equal(mode.activeAuthSelector, undefined);
		assert.equal(await choice, expected);
	}
});

test("ambiguous default IDs do not opt into a login method", () => {
	assert.equal(authPromptDefaultIndex({ type: "select", message: "Login", default: "a",
		options: [{ id: "a", label: "One" }, { id: "a", label: "Two" }] }), undefined);
});

test("manifest-only entrypoint preserves the provider-specific date and fallback", async () => {
	const { getBuiltinModelDataGeneratedAt } = await import("@super-pi/ai/providers/model-data-generated-at");
	const { getBuiltinModelDataGeneratedAt: all } = await import("@super-pi/ai/providers/all");
	assert.equal(all, getBuiltinModelDataGeneratedAt);
	assert.ok(Number.isFinite(all("openrouter")));
	assert.equal(all("unknown-provider"), all());
	assert.equal(all("constructor"), all());
});
