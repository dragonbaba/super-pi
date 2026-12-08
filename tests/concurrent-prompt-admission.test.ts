import assert from "node:assert/strict";
import test from "node:test";
import { ExtensionHookTimeoutError } from "../packages/coding-agent/src/core/extensions/runner.ts";
import type { ExtensionAPI } from "../packages/coding-agent/src/core/extensions/types.ts";
import { alphaSession } from "./helpers/alpha-session.ts";
import { alphaMessage, finalStream } from "./helpers/alpha-stream.ts";

for (const behavior of ["followUp", "steer"] as const) {
	test(`same-tick ${behavior} joins the user run and keeps context once`, async () => {
		const hooks: string[] = [];
		const admitted: boolean[] = [];
		const f = await alphaSession({ extensions: [(pi: ExtensionAPI) => {
			pi.on("before_agent_start", e => {
				hooks.push(e.prompt);
				return { message: { customType: "startup", content: "hook-" + e.prompt, display: false } };
			});
		}] });
		try {
			await f.mode.init();
			f.session.agent.streamFunction = () => finalStream(alphaMessage([{ type: "text", text: "ok" }]));
			await f.session.sendCustomMessage({ customType: "fixture", content: "NEXT_TURN", display: false }, { deliverAs: "nextTurn" });
			await Promise.all([f.session.prompt("FIRST_USER"), f.session.prompt("SECOND_USER", {
				streamingBehavior: behavior, preflightResult: success => admitted.push(success),
			})]);
			assert.equal(new Set(hooks).size, hooks.length, "each input is prepared at most once");
			assert.deepEqual(admitted, [true]);
			const startups = f.session.messages.filter(m => m.role === "custom" && m.customType === "startup");
			assert.equal(startups.length, 1);
			assert.equal(startups[0].role === "custom" && startups[0].content, "hook-FIRST_USER");
			const history = JSON.stringify(f.session.messages.filter(m => m.role !== "custom" || m.customType !== "startup"));
			for (const marker of ["FIRST_USER", "SECOND_USER", "NEXT_TURN"]) assert.equal(history.split(marker).length - 1, 1);
			assert.ok(history.indexOf("FIRST_USER") < history.indexOf("SECOND_USER"));
			assert.equal(f.session.getFollowUpMessages().length + f.session.getSteeringMessages().length, 0);
		} finally { await f.release(); }
	});
}

for (const fail of [false, true]) test(`shell completion and follow-up retain an owner during startup (fail=${fail})`, async () => {
	let markEntered!: () => void;
	let resume!: () => void;
	const entered = new Promise<void>(resolve => { markEntered = resolve; });
	const releaseHook = new Promise<void>(resolve => { resume = resolve; });
	const f = await alphaSession({ extensions: [(pi: ExtensionAPI) => {
		pi.on("before_agent_start", async e => {
			if (e.prompt === "FIRST_USER") {
				markEntered(); await releaseHook;
				if (fail) throw new ExtensionHookTimeoutError("fixture", "before_agent_start", 100);
			}
		});
	}] });
	try {
		await f.mode.init();
		f.session.agent.streamFunction = () => finalStream(alphaMessage([{ type: "text", text: "ok" }]));
		const prompt = f.session.prompt("FIRST_USER");
		await entered;
		await f.session.sendCustomMessage({ customType: "shell-task-completion", content: "TASK_EXITED", display: true },
			{ triggerTurn: true, deliverAs: "followUp" });
		const acknowledgements: boolean[] = [];
		await f.session.prompt("FOLLOW_UP", { streamingBehavior: "followUp", preflightResult: ok => acknowledgements.push(ok) });
		assert.deepEqual(acknowledgements, [true]);
		assert.equal(f.session.getFollowUpMessages().length, 0);
		await f.session.sendCustomMessage({ customType: "fixture", content: "LATER_CONTEXT", display: false }, { deliverAs: "nextTurn" });
		resume();
		if (fail) await assert.rejects(prompt, ExtensionHookTimeoutError);
		else await prompt;
		const first = JSON.stringify(f.session.messages);
		assert.equal(first.split("TASK_EXITED").length - 1, 1);
		assert.equal(first.split("FOLLOW_UP").length - 1, 1);
		assert.equal(first.includes("FIRST_USER"), !fail);
		assert.ok(!first.includes("LATER_CONTEXT"));
		await f.session.prompt("NEXT");
		assert.equal(JSON.stringify(f.session.messages).split("LATER_CONTEXT").length - 1, 1);
	} finally { resume(); await f.release(); }
});
