import assert from "node:assert/strict";
import { Agent } from "../../../packages/agent/src/agent.ts";
import { stream } from "../../../packages/ai/src/api/openai-completions.ts";
import { transformMessages } from "../../../packages/ai/src/api/transform-messages.ts";
import { SubagentParentClient } from "../../../packages/coding-agent/src/core/files/subagent-execution.ts";
import { Feed, answer, collect, digest, fixture, longTag, longText, model, now, receipt, seed } from "./workload.mjs";
import { highResolution, Isolate, Profile } from "./metrics.mjs";

// The same persistent Agent and provider run on both sides. Only terminal
// summaries cross the control channel. The parent owns every workspace tool.
export class WorkerLoop {
	sequence = 0;
	deliveries = 0;
	terminals = 0;
	providerCalls = 0;
	observe = event => {
		if (event.type === "message_update") this.deliveries++;
		if (event.type === "agent_end") this.terminals++;
		if (event.type === "tool_execution_end") this.toolAt = now();
	};
	constructor(tools, index) {
		this.index = index;
		this.tools = tools;
		this.init(model, []);
	}
	init(route, messages) {
		this.agent = new Agent({
			initialState: { model: route, tools: this.tools, messages },
			streamFn: (chosen, context, options) => {
				const follow = context.messages.at(-1)?.role === "toolResult";
				this.providerCalls++;
				if (follow) this.returned = context.messages.at(-1);
				return stream(chosen, context, { apiKey: "offline", signal: options?.signal, maxRetries: 0,
					fetch: async () => follow ? answer() : this.feed.response(options?.signal) });
			},
		});
		this.unsubscribe = this.agent.subscribeObserver(this.observe, { minIntervalMs: 16 });
	}
	abort() { this.agent.abort(); }
	drain() { return this.agent.waitForIdle(); }
	async submit(kind, start = 0) {
		const agent = this.agent;
		const id = "call_" + this.index + "_" + (++this.sequence);
		const feed = this.feed = new Feed(id, kind, start);
		const before = agent.eventDeliveryStats;
		const shown = this.deliveries, ends = this.terminals, calls = this.providerCalls;
		try {
			await agent.prompt(seed + "/" + this.index + "/" + this.sequence);
			await this.drain();
			const history = agent.state.messages, last = history.at(-1);
			if (kind === "fault") {
				assert.equal(last.stopReason, "error");
				assert.match(last.errorMessage, /fixture stream failure/);
				return { fault: true };
			}
			if (kind === "hold") {
				assert.ok(agent.abortRequested || last.stopReason === "aborted");
				return { aborted: true };
			}
			assert.equal(last.stopReason, "stop", last.errorMessage);
			assert.equal(last.content[0].text, "complete");
			const message = history.at(-3), call = message.content.at(-1), result = history.at(-2);
			assert.equal(call.id, id);
			assert.equal(call.name, "read");
			assert.equal(call.arguments.path, fixture);
			assert.ok(call.arguments.tag === (feed.long ? longTag : kind));
			if (feed.long) assert.ok(message.content[0].text === longText);
			assert.equal(result.toolCallId, id);
			assert.equal(this.returned.toolCallId, id);
			assert.equal(result.isError, kind === "deny");
			const output = result.content[0].text;
			if (kind === "large") assert.equal(output.length, 1024 * 1024);
			else if (kind !== "deny") assert.equal(output, receipt);
			assert.equal(this.providerCalls - calls, 2);
			assert.equal(this.terminals - ends, 1);
			const stats = agent.eventDeliveryStats;
			assert.equal(stats.observerErrors + stats.pendingKeys, 0);
			const received = stats.received - before.received, coalesced = stats.coalesced - before.coalesced;
			const delivered = this.deliveries - shown;
			assert.equal(received, coalesced + delivered);
			return { ...feed.summary(), id, received, coalesced, delivered, toolAt: this.toolAt, water: stats.maxPendingKeys,
				check: digest((feed.long ? message.content[0].text : "") + call.arguments.tag + output + last.content[0].text) };
		} finally { feed.cancel(); this.returned = this.feed = undefined; }
	}
	clear() {
		this.agent.reset();
		this.sequence = 0;
	}
	snapshot() {
		const messages = this.agent.state.messages;
		assert.ok(!this.agent.state.isStreaming);
		assert.ok(messages.length && messages.length % 4 === 0);
		for (let i = 0; i < messages.length; i += 4) {
			const call = messages[i + 1].content.at(-1);
			assert.equal(messages[i].content[0].text, seed + "/" + this.index + "/" + (i / 4 + 1));
			assert.equal(messages[i + 2].toolCallId, call.id);
			assert.equal(messages[i + 3].stopReason, "stop");
		}
		const json = JSON.stringify(messages);
		return { json, bytes: Buffer.byteLength(json), pairs: messages.length / 4 };
	}
	restore() {
		const { json, bytes, pairs } = this.snapshot();
		const other = { ...model, id: "alternate" };
		const normalized = transformMessages(JSON.parse(json), other);
		assert.deepEqual(normalized, JSON.parse(json));
		this.close();
		this.init(other, normalized);
		assert.deepEqual(JSON.parse(this.snapshot().json), normalized);
		return { bytes, pairs, prefixEqual: true };
	}
	close() {
		this.unsubscribe();
		this.unsubscribe = undefined;
		this.agent.reset();
		this.agent = undefined;
	}
}

async function serve() {
	const release = await highResolution();
	process.once("exit", release);
	const client = new SubagentParentClient();
	const metrics = new Isolate();
	let loop, profile, busy = false;
	process.on("disconnect", () => {
		loop?.abort();
		client.dispose();
		// Do not leave the sampling timer alive after a parent timeout.
		if (metrics.timer) clearInterval(metrics.timer);
	});
	async function handle(op, args) {
		switch (op) {
			case "start":
				metrics.begin(args[2]);
				metrics.cpu = undefined; // include boot CPU in cold-start phases
				await client.initialize();
				if (args[1]) throw Error("fixture initialization failure");
				loop = new WorkerLoop(Object.values(client.definitions()), args[0]);
				return process.pid;
			case "begin":
				metrics.begin(args[0]);
				if (args[1]) { profile = new Profile(); await profile.start(); }
				return;
			case "end": {
				const data = metrics.end();
				if (profile) { data.profile = await profile.stop(); profile = undefined; }
				return data;
			}
			case "submit": return loop.submit(...args);
			case "idle": return { cpu: process.cpuUsage(), calls: loop.providerCalls };
			case "clear": return loop.clear();
			case "snapshot": return loop.snapshot();
			case "restore": return loop.restore();
			case "close": {
				const ref = loop && new WeakRef(loop.agent);
				loop?.close();
				loop = undefined;
				client.dispose();
				if (args[0]) await collect();
				return { retained: args[0] && ref?.deref() ? 1 : 0 };
			}
			default: throw Error("Unexpected control command");
		}
	}
	process.on("message", async packet => {
		if (typeof packet === "string") return; // production workspace channel
		if (packet.op === "abort") { loop?.abort(); return; }
		assert.ok(!busy);
		busy = true;
		try {
			const value = await handle(packet.op, packet.args);
			process.send({ value });
		} catch (e) { process.send({ error: e.stack }); }
		finally {
			busy = false;
			if (packet.op === "close") process.disconnect();
		}
	});
}
if (import.meta.main && process.send) await serve();
