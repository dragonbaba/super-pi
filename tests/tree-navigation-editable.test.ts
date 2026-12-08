import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, TreePreparation } from "../packages/coding-agent/src/core/extensions/types.ts";
import { alphaSession } from "./helpers/alpha-session.ts";
import { alphaMessage } from "./helpers/alpha-stream.ts";

test("tree preparation follows the effective destination for editable ancestors, roots and sibling branches", async () => {
	let cancel = false;
	const events: TreePreparation[] = [];
	const f = await alphaSession({ extensions: [(pi: ExtensionAPI) => pi.on("session_before_tree", e => {
		events.push(e.preparation);
		if (cancel) return { cancel: true };
		if (e.preparation.userWantsSummary) return { summary: { summary: "former branch" } };
	})] });
	try {
		await f.mode.init();
		const m = f.sessionManager;
		m.resetLeaf();
		const root = m.appendMessage({ role: "user", content: "root question", timestamp: 1 });
		const answer = m.appendMessage(alphaMessage([{ type: "text", text: "root answer" }]));
		const custom = m.appendCustomMessageEntry("note", "editable note", true);
		const end = m.appendMessage(alphaMessage([{ type: "text", text: "late answer" }]));
		assert.deepEqual(await f.session.navigateTree(end), { cancelled: false });
		assert.equal(events.length, 0);
		cancel = true;
		assert.equal((await f.session.navigateTree(custom)).cancelled, true);
		assert.equal(m.getLeafId(), end);
		cancel = false;
		const summary = await f.session.navigateTree(custom, { summarize: true });
		assert.equal(summary.editorText, "editable note");
		assert.equal(summary.summaryEntry?.parentId, answer);
		assert.equal(events.at(-1)?.targetId, custom);
		assert.equal(events.at(-1)?.commonAncestorId, answer);
		assert.deepEqual(events.at(-1)?.entriesToSummarize.map(e => e.id), [custom, end]);

		m.branch(root);
		const sibling = m.appendMessage(alphaMessage([{ type: "text", text: "other answer" }]));
		assert.equal((await f.session.navigateTree(custom)).editorText, "editable note");
		assert.equal(m.getLeafId(), answer);
		assert.equal(events.at(-1)?.commonAncestorId, root);
		assert.deepEqual(events.at(-1)?.entriesToSummarize.map(e => e.id), [sibling]);
		const rootResult = await f.session.navigateTree(root);
		assert.equal(rootResult.editorText, "root question");
		assert.equal(m.getLeafId(), null);
		assert.equal(events.at(-1)?.commonAncestorId, null);
		assert.deepEqual(events.at(-1)?.entriesToSummarize.map(e => e.id), [root, answer]);
	} finally { await f.release(); }
});

test("the interactive tree selector returns a current user or custom leaf to the editor", async () => {
	const f = await alphaSession({ settings: { branchSummary: { skipPrompt: true } } });
	try {
		await f.mode.init();
		const m = f.sessionManager;
		m.resetLeaf();
		let select!: (id: string) => Promise<void>;
		f.internal.showSelector = (factory: (done: () => void) => { component: { getTreeList(): { onSelect: typeof select } } }) => {
			select = factory(() => {}).component.getTreeList().onSelect;
		};
		for (const kind of ["user", "custom"]) {
			const id = kind === "user" ? m.appendMessage({ role: "user", content: "edit user", timestamp: 1 })
				: m.appendCustomMessageEntry("note", "edit custom", true);
			f.internal.editor.setText("");
			f.internal.showTreeSelector();
			await select(id);
			assert.equal(f.internal.editor.getText(), "edit " + kind);
			assert.equal(m.getLeafId(), null);
		}
	} finally { await f.release(); }
});
