import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { loadGoalStateFromSession } from "../packages/goal/src/persistence.ts";

function goal(id: string) {
	return { id, text: id, status: "paused", startedAt: 1, updatedAt: 1, iteration: 0,
		tokensUsed: 0, timeUsedSeconds: 0, baselineTokens: 0 };
}

test("restore uses only the selected branch and stops at its newest canonical record", () => {
	const session = SessionManager.inMemory();
	for (let index = 0; index < 10_000; index++) session.appendCustomEntry("noise", null);
	const fork = session.appendCustomEntry("goal-state", { goal: goal("shared") });
	session.appendCustomEntry("goal-state", { goal: goal("sibling") });
	session.branch(fork);
	session.appendCustomEntry("goals-state", { goals: [goal("legacy")] });
	let parentReads = 0;
	const manager = {
		getLeafEntry: () => session.getLeafEntry(),
		getEntryCount: () => session.getEntryCount(),
		getEntry: (id: string) => { parentReads++; return session.getEntry(id); },
		getBranch: () => assert.fail("restore materialized the branch"),
	};
	assert.equal(loadGoalStateFromSession({ sessionManager: manager }).goal?.id, "shared");
	assert.equal(parentReads, 1);
	for (const data of [{ goal: null }, { goal: "corrupt" }]) {
		session.appendCustomEntry("goal-state", data);
		const restored = loadGoalStateFromSession({ sessionManager: manager });
		assert.equal(restored.source, "canonical");
		assert.equal(restored.goal, undefined);
	}
	assert.equal(parentReads, 1);
});

test("legacy restore preserves the newest queue and supports older session APIs", () => {
	const session = SessionManager.inMemory();
	assert.equal(loadGoalStateFromSession({ sessionManager: session }).source, "none");
	session.appendCustomEntry("goals-state", { goal: goal("old") });
	session.appendCustomEntry("goals-state", { goals: [goal("current"), goal("next")] });
	session.appendCustomEntry("noise", null);
	for (const manager of [session, { getBranch: () => session.getBranch(), getEntries: () => [] },
		{ getEntries: () => session.getEntries() }]) {
		const restored = loadGoalStateFromSession({ sessionManager: manager });
		assert.equal(restored.source, "legacy-goals");
		assert.equal(restored.goal?.id, "current");
		assert.deepEqual(restored.queue.map((item) => item.id), ["next"]);
	}
});
