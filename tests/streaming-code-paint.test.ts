import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { test } from "node:test";
import type { AssistantMessage } from "../packages/ai/src/types.ts";
import { releaseComponentRenderCaches, RetainedItem } from "@super-pi/tui";
import { AssistantMessageComponent } from "../packages/coding-agent/src/modes/interactive/components/assistant-message.ts";
import { CodePaintQueue, MessageCodePaint } from "../packages/coding-agent/src/modes/interactive/components/code-paint.ts";
import { MAX_PAINT_BLOCKS, MAX_PAINT_SOURCE_UNITS, type CodePaintRequest } from "../packages/coding-agent/src/modes/interactive/components/code-paint-protocol.ts";
import { loadAllHighlightLanguages } from "../packages/coding-agent/src/utils/syntax-highlight.ts";
import { getMarkdownTheme, initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

function completion() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { resolve, promise };
}

function message(text: string, stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return { role: "assistant", stopReason, content: [{ type: "text", text }] } as AssistantMessage;
}

interface QueueState {
	worker?: object;
	active?: CodePaintRequest;
	pending?: CodePaintRequest;
}

test("a missing grammar leaves only its own block plain and the worker accepts the next job", async () => {
	const worker = new Worker(new URL("../packages/coding-agent/src/modes/interactive/components/code-paint-worker.ts", import.meta.url), { execArgv: [] });
	try {
		for (const languages of [["missing-grammar", "js"], ["js"]]) {
			const reply = once(worker, "message");
			worker.postMessage({ languages, sources: languages.map(() => "const x = 1;"), fullRegistry: true });
			const [html] = await reply;
			assert.equal(html.length, languages.length);
			if (languages.length > 1) assert.equal(html[0], undefined);
			assert.match(html.at(-1), /hljs-keyword/);
		}
	} finally { await worker.terminate(); }
});

test("registry readiness invalidates both finished and outstanding eager-only paint", { timeout: 10_000 }, async (t) => {
	initTheme("dark");
	const queue = new CodePaintQueue();
	const src = message('```tsx\nconst view = <div className="box">text</div>;\n```', "stop");
	const owners = [new AssistantMessageComponent(), new AssistantMessageComponent()];
	const delayed = new AssistantMessageComponent();
	const json = message('```json\n{"value":true}\n```', "stop");
	const colored = completion();
	delayed.enableCodePaint(queue, owner => { owner.invalidate(); colored.resolve(); });
	delayed.updateContent(json, false);
	assert.deepEqual(delayed.render(80), new AssistantMessageComponent(json).render(80));
	t.after(() => { owners.length = 0; releaseComponentRenderCaches(delayed); });
	const signals = [completion(), completion()];
	try {
		for (let i = 0; i < owners.length; i++) {
			const owner = owners[i]!;
			owner.enableCodePaint(queue, () => { owner.invalidate(); signals[i]!.resolve(); });
			owner.updateContent(src, true);
			owner.updateContent(src, false);
			owner.render(80);
			if (i === 0) await signals[0]!.promise;
		}
		await loadAllHighlightLanguages();
		delayed.invalidate();
		delayed.render(80);
		await colored.promise;
		assert.deepEqual(delayed.render(80), new AssistantMessageComponent(json).render(80));
		const rich = new AssistantMessageComponent(src).render(80);
		for (let i = 0; i < owners.length; i++) {
			signals[i] = completion();
			owners[i]!.invalidate();
			owners[i]!.render(80);
			await signals[i]!.promise;
			assert.deepEqual(owners[i]!.render(80), rich);
		}
	} finally { await queue.close(); }
});

test("streamed TS paint uses parsed blocks, repaints only its completion and survives an identical final body", { timeout: 10_000 }, async (t) => {
	initTheme("dark");
	await loadAllHighlightLanguages();
	const queue = new CodePaintQueue();
	const theme = getMarkdownTheme();
	const component = new AssistantMessageComponent(undefined, false, theme);
	const item = new RetainedItem(component, { id: "stream", version: 0 });
	// The UI retains a mounted item while the worker holds only a weak owner.
	t.after(() => item.release());
	const painted = completion();
	component.enableCodePaint(queue, owner => {
		assert.equal(owner, component);
		item.invalidate();
		painted.resolve();
	});
	const src = ["```TS", "const x = \"中文\";", "\t/* multiline", "comment */", "```", "", "```tsx", 'const view = <div className="box">value</div>;', 'const cssText = css`body { color: red; }`;', "```", "", "```js", "const y = 10;", "```"].join("\n");
	try {
		component.updateContent(message(src, "stop"), true);
		const mono = item.render(75);
		const reference = new AssistantMessageComponent(message(src, "stop"), false, theme);
		const rich = reference.render(75);
		assert.deepEqual(mono.map(stripVTControlCharacters), rich.map(stripVTControlCharacters));
		assert.notDeepEqual(mono, rich);
		component.updateContent(message(src, "stop"), false);
		item.complete();
		assert.deepEqual(item.render(75), mono);
		await painted.promise;
		assert.deepEqual(item.render(75), rich);
		assert.deepEqual(item.render(34), reference.render(34));
	} finally { await queue.close(); }
});

test("supported languages defer text and thinking paint, separating identical bodies by language", { timeout: 10_000 }, async (t) => {
	initTheme("dark");
	await loadAllHighlightLanguages();
	const queue = new CodePaintQueue();
	const theme = getMarkdownTheme();
	const calls: string[] = [];
	const owner = new AssistantMessageComponent(undefined, false, { ...theme, highlightCode(code, lang) {
		calls.push(lang ?? "");
		return theme.highlightCode!(code, lang);
	} });
	let applied = 0;
	let signal = completion();
	t.after(() => releaseComponentRenderCaches(owner));
	owner.enableCodePaint(queue, component => { applied++; component.invalidate(); signal.resolve(); });
	const blocks = ["JS", "py", "rust", "sh", "json", "c", "tsx", "css", "js"];
	const text = blocks.map(lang => "```" + lang + "\nconst value = true;\n```").join("\n\n");
	const src = message(text, "stop");
	src.content.unshift({ type: "thinking", thinking: "```python\nprint('hello')\n```" });
	try {
		owner.updateContent(src, true);
		const first = owner.render(80);
		assert.deepEqual(calls, []);
		assert.equal((queue as unknown as QueueState).worker, undefined);
		owner.updateContent(src, false);
		assert.deepEqual(owner.render(80), first);
		assert.deepEqual(calls, []);
		await signal.promise;
		const reference = new AssistantMessageComponent(src);
		assert.deepEqual(first.map(stripVTControlCharacters), reference.render(80).map(stripVTControlCharacters));
		assert.deepEqual(owner.render(80), reference.render(80));
		assert.deepEqual(owner.render(32), reference.render(32));
		assert.deepEqual(calls, []);
		signal = completion();
		owner.setMarkdownTheme(getMarkdownTheme());
		owner.render(80);
		await signal.promise;
		assert.equal(applied, 2);
		assert.deepEqual(owner.render(80), reference.render(80));
	} finally { await queue.close(); }
});

test("the paint queue bounds active and pending sources and drops cancelled payloads before a reply", async () => {
	initTheme("dark");
	const queue = new CodePaintQueue();
	const theme = getMarkdownTheme();
	const owner = new AssistantMessageComponent();
	const paint = new MessageCodePaint(queue, theme, owner, () => assert.fail("stale paint"));
	const state = queue as unknown as QueueState;
	try {
		paint.reset(true, theme);
		paint.highlight("x".repeat(MAX_PAINT_SOURCE_UNITS), "js");
		paint.highlight("a".repeat(MAX_PAINT_SOURCE_UNITS - 2), "js");
		paint.highlight("overflow", "py");
		paint.finishRender();
		assert.deepEqual(state.active?.languages, ["js"]);
		assert.equal(state.active?.sources[0].length, MAX_PAINT_SOURCE_UNITS - 2);
		paint.reset(true, theme);
		assert.equal(state.active?.sources.length, 0);
		for (let i = 0; i < MAX_PAINT_BLOCKS + 1; i++) {
			paint.highlight(String(i), "rust");
			paint.highlight(String(i), "rust");
		}
		paint.finishRender();
		assert.equal(state.pending?.sources.length, MAX_PAINT_BLOCKS);
		assert.equal(state.pending?.languages.length, MAX_PAINT_BLOCKS);
		paint.reset(false, theme);
		assert.equal(state.pending, undefined);
	} finally { await queue.close(); }
	assert.equal(state.worker, undefined);
	assert.equal(state.active, undefined);
});

test("aborted output stays unqueued after theme changes and a released completion can repaint on remount", { timeout: 10_000 }, async (t) => {
	initTheme("dark");
	const queue = new CodePaintQueue();
	const component = new AssistantMessageComponent();
	t.after(() => releaseComponentRenderCaches(component));
	const painted = completion();
	let applied = 0;
	component.enableCodePaint(queue, c => { applied++; c.invalidate(); painted.resolve(); });
	const src = "```js\nconst x = 1;\n```";
	try {
		component.updateContent(message(src, "aborted"), false);
		component.setMarkdownTheme(getMarkdownTheme());
		component.render(80);
		assert.equal((queue as unknown as QueueState).worker, undefined);
		const final = message(src, "stop");
		component.updateContent(final, false);
		component.render(80);
		releaseComponentRenderCaches(component);
		component.render(80);
		assert.ok((queue as unknown as QueueState).pending);
		await painted.promise;
		assert.equal(applied, 1);
		assert.deepEqual(component.render(80), new AssistantMessageComponent(final).render(80));
	} finally { await queue.close(); }
});

test("replaced, aborted and retired completions cannot apply stale colors", { timeout: 10_000 }, async (t) => {
	initTheme("dark");
	const queue = new CodePaintQueue();
	const component = new AssistantMessageComponent();
	const item = new RetainedItem(component, { id: "latest", version: 0 });
	t.after(() => item.release());
	let applied = 0;
	const painted = completion();
	component.enableCodePaint(queue, c => { applied++; c.invalidate(); painted.resolve(); });
	function finish(text: string) {
		component.updateContent(message(text, "stop"), true);
		component.render(80);
		component.updateContent(message(text, "stop"), false);
		component.render(80);
	}
	const src = "```typescript\n" + "// line\n".repeat(500) + "```";
	try {
		finish(src);
		component.updateContent(message(src, "aborted"), false);
		assert.match(component.render(80).join("\n"), /Operation aborted/);
		finish(src + "\nold");
		const latest = src + "\nlatest";
		finish(latest);
		await painted.promise;
		assert.equal(applied, 1);
		assert.deepEqual(component.render(80), new AssistantMessageComponent(message(latest, "stop")).render(80));
		finish(src);
		queue.retire();
		await queue.close();
		await delay(0);
		assert.equal(applied, 1);
	} finally { await queue.close(); }
});
