import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import hljs from "highlight.js/lib/core.js";
import { loadAllHighlightLanguages, supportsLanguage } from "../packages/coding-agent/src/utils/syntax-highlight.ts";

test("background grammar preparation yields with only eager grammars visible, then publishes the stock registry", async () => {
	const eager = hljs.listLanguages();
	assert.equal(eager.length, 20);
	assert.ok(supportsLanguage("JS"));
	assert.ok(!supportsLanguage("xml"));
	const turn = nextTurn();
	const ready = loadAllHighlightLanguages();
	assert.equal(loadAllHighlightLanguages(), ready);
	await turn;
	assert.deepEqual(hljs.listLanguages(), eager);
	while (!supportsLanguage("xml")) {
		assert.deepEqual(hljs.listLanguages(), eager);
		const finished = await Promise.race([ready.then(() => true), nextTurn(false)]);
		if (finished) break;
	}
	await ready;
	assert.equal(loadAllHighlightLanguages(), ready);
	const languages = hljs.listLanguages();
	assert.equal(languages.length, 191);
	const actual = [];
	for (const name of languages) {
		const language = hljs.getLanguage(name)!;
		assert.notEqual(language.rawDefinition!(), language, name);
		actual.push([name, language.name, language.aliases ?? [], !!language.disableAutodetect]);
	}
	// Use a fresh copy of the dependency's index with the original eager insertion order.
	const reference = spawnSync(process.execPath, ["-e", `
		const h = require("highlight.js/lib/core.js");
		for (const name of ${JSON.stringify(eager)}) h.registerLanguage(name, require("highlight.js/lib/languages/" + name));
		require("highlight.js/lib/index.js");
		console.log(JSON.stringify(h.listLanguages().map(name => {
			const l = h.getLanguage(name);
			return [name, l.name, l.aliases ?? [], !!l.disableAutodetect];
		})));
	`], { encoding: "utf8" });
	assert.equal(reference.status, 0, reference.stderr);
	assert.deepEqual(actual, JSON.parse(reference.stdout));
	for (const alias of ["html", "tsx", "yml", "ps1", "c++"]) assert.ok(supportsLanguage(alias), alias);
	assert.ok(!supportsLanguage("../not-a-grammar"));
});

test("a missing late grammar leaves eager rendering usable without publishing a partial registry", () => {
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
		import { registerHooks } from "node:module";
		import h from "highlight.js/lib/core.js";
		import { loadAllHighlightLanguages } from "./packages/coding-agent/src/utils/syntax-highlight.ts";
		let failed = false;
		const hook = registerHooks({ load(url, context, next) {
			if (url.endsWith("/highlight.js/lib/languages/zephir.js")) {
				failed = true;
				throw new Error("missing grammar");
			}
			return next(url, context);
		} });
		await loadAllHighlightLanguages();
		hook.deregister();
		console.log(JSON.stringify([failed, h.listLanguages().length, !!h.getLanguage("py"), !!h.getLanguage("xml")]));
	`], { encoding: "utf8" });
	assert.equal(child.status, 0, child.stderr);
	assert.deepEqual(JSON.parse(child.stdout), [true, 20, true, false]);
});
