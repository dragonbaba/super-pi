import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { alphaSession } from "../../tests/helpers/alpha-session.ts";
import { EPOCH_MODEL, epochAssistant } from "../../tests/helpers/compaction-epoch-fixture.ts";
import { measureSteps } from "./tui-baseline-metrics.ts";

const sampling = process.argv.includes("--sample");
const f = await alphaSession({ g2: false });
try {
	const manager = f.sessionManager;
	f.session.agent.state.model = EPOCH_MODEL;
	manager.getCwd = () => process.cwd();
	let copies = 0, lookups = 0, rows = 0;
	const branch = manager.getBranch.bind(manager);
	const get = manager.getEntry.bind(manager);
	manager.getBranch = from => { copies++; return branch(from); };
	manager.getEntry = id => { lookups++; return get(id); };
	const footer = f.internal.footer;
	function frame(): void {
		rows += footer.render(160).length;
	}
	function digest(): string {
		return createHash("sha256").update(JSON.stringify(footer.render(160))).digest("hex");
	}
	for (const phase of ["plain", "checkpoint", "pending"]) {
		if (phase === "plain") {
			for (let i = 0; i < 4999; i++) manager.appendCustomEntry("fixture");
			manager.appendMessage(epochAssistant(6400));
		} else if (phase === "checkpoint") {
			manager.appendCompaction("summary", manager.getLeafId()!, 6400);
			manager.appendMessage(epochAssistant(2400));
			for (let i = 0; i < 5000; i++) manager.appendCustomEntry("noise");
		} else {
			manager.appendCustomEntry("compaction-usage-ledger-v2", {
				schemaVersion: 2, component: "remote_compaction", status: "provider_completed",
				model: EPOCH_MODEL.provider + "/" + EPOCH_MODEL.id, operationId: "fixture",
			});
		}
		f.session.agent.state.messages = manager.buildSessionContext().messages;
		const expected = digest();
		const usage = f.session.getContextUsage()!;
		assert.equal(usage.tokens, phase === "plain" ? 6400 : 2400);
		assert.equal(usage.automaticCompactionBlocked !== undefined, phase === "pending");
		for (let i = 0; i < 40; i++) frame();
		rows = copies = lookups = 0;
		const m = await measureSteps(1000, frame, sampling);
		const result = {
			phase, copies, lookups, rows, expected, first: m.firstMs, p50: m.p50Ms, p95: m.p95Ms,
			cpu: m.cpuMs, gc: m.gcCount, peak: m.observedPeakHeapBytes, live: m.liveHeapDeltaBytes,
			bytesPerFrame: m.allocation && m.allocation.sampledBytes / m.count,
			top: m.allocation?.top[0]?.functionName,
		};
		assert.equal(digest(), expected);
		console.log(JSON.stringify(result));
	}
} finally { await f.release(); }
