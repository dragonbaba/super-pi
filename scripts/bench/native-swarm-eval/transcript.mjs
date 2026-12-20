import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { alphaSession } from "./helpers/alpha-session.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

initTheme("dark");
const f = await alphaSession({ codemode: true, mediaReader: true, g2: false });
try {
	const ui = f.internal, chat = ui.chatContainer;
	const widths = [120, 65];
	const counts = () => widths.map(width => chat.render(width).length);
	const timers = () => process.getActiveResourcesInfo().filter(kind => kind === "Timeout").length;
	assert.deepEqual(counts(), [0, 0]);
	const history = [];
	for (const customType of ["subagent-completion", "shell-task-completion"]) {
		const message = { role: "custom", customType, content: "private-report", display: true, timestamp: 1 };
		history.push(message);
		await ui.handleEvent({ type: "message_start", message });
	}
	const reports = counts();
	chat.clear();
	const before = timers();
	for (let i = 0; i < 1000; i++) {
		const id = "t" + i, name = "subagent", args = { background: true, task: "private-task" };
		const result = { role: "toolResult", toolName: name, toolCallId: id, isError: false, timestamp: 2,
			content: [{ type: "text", text: "private-receipt" }], details: { backgroundCount: 1 } };
		await ui.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
		await ui.handleEvent({ type: "tool_execution_end", toolCallId: id, toolName: name, result, isError: false });
		if (!i) history.push({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse", timestamp: 1 }, result);
	}
	const launches = counts(), components = chat.children.length;
	const retained = chat.getRetainedStats().retainedItems;
	const pending = ui.pendingTools.size + (ui.pendingToolResultDiscoveries?.size ?? 0) + (ui.attachedToolResultDiscoveries?.size ?? 0);
	const extraTimers = timers() - before;
	chat.clear();
	ui.renderSessionItems(history);
	const replay = counts();
	ui.setToolsExpanded(true);
	// The user's expand command itself adds a visible status line.
	const expanded = widths.map(width => chat.render(width).filter(line =>
		/private-|subagent-completion|shell-task-completion/.test(stripVTControlCharacters(line))).length);
	chat.clear();
	ui.renderSessionItems([{ role: "user", content: "branch-marker", timestamp: 3 }]);
	for (const w of widths) {
		const visible = chat.render(w).join("\n");
		assert.match(visible, /branch-marker/);
		assert.doesNotMatch(visible, /private-/);
	}
	console.log(JSON.stringify({ reports, launches, replay, expanded, components, retained, pending, extraTimers }));
} finally { await f.release(); }
