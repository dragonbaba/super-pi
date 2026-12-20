import assert from "node:assert/strict";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { selectResponsesSuffix } from "../packages/coding-agent/src/core/responses-history.ts";

const rows = [];
for (const size of [500, 5000, 20000]) {
	const manager = SessionManager.inMemory();
	const entry = timestamp => ({ role: "user", content: "identical", timestamp });
	let old;
	for (let i = 0; i < size; i++) old = manager.appendMessage(entry(i));
	const checkpointId = manager.appendCompaction("summary", old, size, {}, true, undefined, []);
	const history = { checkpointId, scope: "test", version: 2, items: [], reservedTokens: 1 };
	const latest = entry(size - 1);
	manager.appendMessage(latest);
	const messages = manager.buildSessionContext().messages;
	assert.equal(messages.at(-1), latest);
	const branch = manager.getBranch.bind(manager);
	const lookup = manager.getEntry.bind(manager);
	const leaf = manager.getLeafEntry.bind(manager);
	let branches = 0, visits = 0;
	manager.getBranch = (...args) => {
		const items = branch(...args);
		branches++;
		visits += items.length;
		return items;
	};
	manager.getEntry = id => { visits++; return lookup(id); };
	manager.getLeafEntry = () => { visits++; return leaf(); };
	for (let i = 0; i < 600; i++) {
		if (i === 100) branches = visits = 0;
		const suffix = selectResponsesSuffix(manager, messages, history);
		assert.equal(suffix.length, 1);
		assert.equal(suffix[0], latest);
	}
	rows.push({ size, branches, visits: visits / 500 });
}
console.log(JSON.stringify(rows));
