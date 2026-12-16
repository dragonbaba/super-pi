import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AssistantMessageEventStream } from "../../packages/ai/dist/utils/event-stream.js";

// The first request stays active until Escape. The next one completes normally.
// Never write a diagnostic into the PTY data stream.
export default function responsivenessProvider(pi) {
	const provider = "responsiveness-fixture";
	const requests = [];
	const initialLines = Number(process.env.SP_BENCH_LINES);
	if (initialLines !== 60 && initialLines !== 1600) throw new Error("Missing benchmark workload");
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	pi.registerProvider(provider, {
		baseUrl: "https://fixture.invalid", api: "openai-responses", apiKey: "offline-fixture",
		models: [{ id: "fixture", name: "fixture", reasoning: false, input: ["text"], cost, contextWindow: 128000, maxTokens: 64000 }],
		streamSimple(model, _context, options) {
			const stream = new AssistantMessageEventStream();
			const first = requests.length === 0;
			const stats = { deltas: 0, lines: 0, outcome: "pending", maxTickGapMs: 0, stdoutDrains: 0,
				bufferedWindows: 0, peakBufferedBytes: 0, maxHoldMs: 0 };
			requests.push(stats);
			const block = { type: "text", text: "" };
			const message = {
				role: "assistant", content: [block], api: model.api, provider, model: model.id, timestamp: Date.now(),
				usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } }, stopReason: "pending",
			};
			let last = performance.now();
			// Hold real write callbacks in this isolated CLI. Never claim that
			// a reader pause by itself exhausted the Windows pipe buffer.
			let heldSince, releaseTimer;
			function release() {
				if (heldSince === undefined) return;
				clearTimeout(releaseTimer);
				stats.maxHoldMs = Math.max(stats.maxHoldMs, performance.now() - heldSince);
				if (process.stdout.writableLength > 0) stats.bufferedWindows++;
				stats.peakBufferedBytes = Math.max(stats.peakBufferedBytes, process.stdout.writableLength);
				heldSince = undefined;
				process.stdout.uncork();
			}
			function hold() {
				if (heldSince !== undefined) return;
				process.stdout.cork();
				heldSince = performance.now();
				releaseTimer = setTimeout(release, 120);
			}
			const gate = first && process.env.SP_BENCH_GATE === "1" ? setInterval(hold, 250) : undefined;
			function drain() { stats.stdoutDrains++; }
			function finish(reason) {
				if (stats.outcome !== "pending") return;
				stats.outcome = message.stopReason = reason;
				clearInterval(timer);
				clearInterval(gate);
				release();
				process.stdout.off("drain", drain);
				options.signal.removeEventListener("abort", abort);
				if (reason === "stop") {
					stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: message });
					stream.push({ type: "done", reason, message });
				} else {
					stream.push({ type: "error", reason, error: message });
				}
			}
			function abort() { finish("aborted"); }
			function tick() {
				const now = performance.now();
				stats.maxTickGapMs = Math.max(stats.maxTickGapMs, now - last);
				last = now;
				const lines = first && !stats.deltas ? initialLines : 2;
				let delta = "";
				for (let i = 0; i < lines; i++) {
					const id = String(++stats.lines).padStart(5, "0");
					delta += (first ? "B" : "F") + id + " 这是**中文**测试 `assistant-" + id + "` 说明。\n";
				}
				stats.deltas++;
				block.text += delta;
				stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
				if (!first && stats.deltas === 40) finish("stop");
				if (first && stats.deltas === 1000) finish("error");
			}
			stream.push({ type: "start", partial: message });
			stream.push({ type: "text_start", contentIndex: 0, partial: message });
			const timer = setInterval(tick, 25);
			process.stdout.on("drain", drain);
			if (options.signal.aborted) abort();
			else options.signal.addEventListener("abort", abort, { once: true });
			return stream;
		},
	});
	pi.on("session_start", async (_event, ctx) => {
		if (process.env.SP_BENCH_START_NS) performance.mark("fixture-model-start");
		const model = ctx.modelRegistry.find(provider, "fixture");
		if (!model || !await pi.setModel(model)) throw new Error("Offline fixture model unavailable");
		if (process.env.SP_BENCH_START_NS) performance.mark("fixture-model-selected");
	});
	pi.on("agent_end", (_event, ctx) => {
		ctx.ui.notify("TURN_" + requests.length + "_" + requests.at(-1).outcome, "info");
	});
	pi.registerCommand("endcheck", { description: "Exit the benchmark", handler: async (_args, ctx) => ctx.shutdown() });
	pi.on("session_shutdown", () => {
		writeFileSync(join(process.cwd(), "outcomes.json"), JSON.stringify(requests));
	});
}
