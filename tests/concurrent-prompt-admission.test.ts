import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "../packages/coding-agent/src/core/extensions/types.ts";
import { alphaSession } from "./helpers/alpha-session.ts";
import { alphaMessage, finalStream } from "./helpers/alpha-stream.ts";

for (const behavior of ["followUp", "steer"] as const) {
	test(`same-tick ${behavior} joins the user run and keeps context once`, async () => {
		const hooks: string[] = [];
		const admitted: boolean[] = [];
		const f = await alphaSession({ extensions: [(pi: ExtensionAPI) => {
			pi.on("before_agent_start", e => { hooks.push(e.prompt); });
		}] });
		try {
			await f.mode.init();
			f.session.agent.streamFunction = () => finalStream(alphaMessage([{ type: "text", text: "ok" }]));
			await f.session.sendCustomMessage({ customType: "fixture", content: "NEXT_TURN", display: false }, { deliverAs: "nextTurn" });
			await Promise.all([f.session.prompt("FIRST_USER"), f.session.prompt("SECOND_USER", {
				streamingBehavior: behavior, preflightResult: success => admitted.push(success),
			})]);
			assert.deepEqual(hooks, ["FIRST_USER"]);
			assert.deepEqual(admitted, [true]);
			const history = JSON.stringify(f.session.messages);
			for (const marker of ["FIRST_USER", "SECOND_USER", "NEXT_TURN"]) assert.equal(history.split(marker).length - 1, 1);
			assert.ok(history.indexOf("FIRST_USER") < history.indexOf("SECOND_USER"));
			assert.equal(f.session.getFollowUpMessages().length + f.session.getSteeringMessages().length, 0);
		} finally { await f.release(); }
	});
}

test("a shell completion delivered during before_agent_start queues without waiting on the hook", async () => {
	let markEntered!: () => void;
	let resume!: () => void;
	const entered = new Promise<void>(resolve => { markEntered = resolve; });
	const releaseHook = new Promise<void>(resolve => { resume = resolve; });
	const f = await alphaSession({ extensions: [(pi: ExtensionAPI) => {
		pi.on("before_agent_start", async e => {
			if (e.prompt === "FIRST_USER") { markEntered(); await releaseHook; }
		});
	}] });
	try {
		await f.mode.init();
		f.session.agent.streamFunction = () => finalStream(alphaMessage([{ type: "text", text: "ok" }]));
		const prompt = f.session.prompt("FIRST_USER");
		await entered;
		await f.session.sendCustomMessage({ customType: "shell-task-completion", content: "TASK_EXITED", display: true },
			{ triggerTurn: true, deliverAs: "followUp" });
		assert.equal(f.session.messages.length, 0);
		await f.session.sendCustomMessage({ customType: "fixture", content: "LATER_CONTEXT", display: false }, { deliverAs: "nextTurn" });
		resume();
		await prompt;
		const first = JSON.stringify(f.session.messages);
		assert.equal(first.split("TASK_EXITED").length - 1, 1);
		assert.ok(first.indexOf("FIRST_USER") < first.indexOf("TASK_EXITED"));
		assert.ok(!first.includes("LATER_CONTEXT"));
		await f.session.prompt("NEXT");
		assert.equal(JSON.stringify(f.session.messages).split("LATER_CONTEXT").length - 1, 1);
	} finally { resume(); await f.release(); }
});
