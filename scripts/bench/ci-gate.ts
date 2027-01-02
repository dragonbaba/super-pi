import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseBenchmarkResult } from "./benchmark.ts";
import { verifyBenchmarkCounts } from "./compare.ts";
import { BENCHMARK_FIXTURE_VERSION } from "./fixtures.ts";

function measure(script: string, args: string[]): string {
	return execFileSync(process.execPath, [
		"--expose-gc", "--experimental-strip-types", fileURLToPath(new URL(script, import.meta.url)), ...args,
	], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

// The stream report exposes the last iteration's counters. Measure exactly one
// burst so a later success cannot mask an earlier measured failure.
const deltas = 20_000;
const stream = parseBenchmarkResult(measure("./stream-events.ts", [
	"--verify-output", "--updates", String(deltas), "--warmup", "1", "--runs", "1",
]));
assert.equal(stream.name, "stream-events");
assert.equal(stream.fixture, `${BENCHMARK_FIXTURE_VERSION}:assistant-deltas:${deltas}:delivery-latest:burst`);
assert.equal(stream.warmupRuns, 1);
assert.equal(stream.measuredRuns, 1);
verifyBenchmarkCounts({
	updates: deltas, verifiedOutput: 1, eventsDelivered: 1, snapshots: 1,
	coalesced: deltas + 1, maxPendingKeys: 1, legacyDelivery: 0, producerPaceMs: 0,
}, stream.metrics);

const updates = 500, structuralUpdates = 1_000;
const tui = JSON.parse(measure("./tui-real-leaf-allocations.ts", [
	"--assistant-fixture", "alternating-tail", "--assistant-transform", "streaming",
	"--updates", String(updates), "--warmup", "50", "--structural-updates", String(structuralUpdates),
	"--instrument-components", "--verify-output",
]));
assert.equal(tui.schemaVersion, 1);
assert.equal(tui.benchmark, "tui-assistant-leaf-allocations");
assert.equal(tui.commit, stream.commit);
const result = tui.fixtures[0].results[0];
assert.equal(result.name, "alternating-tail");
assert.equal(result.metrics.assistantTransform, "streaming");
assert.equal(result.metrics.allocationMetricsAvailable, true);
assert.equal(result.warmup, 50);
assert.equal(result.framesReceived, result.warmup + updates, "terminal frame count");
assert.equal(result.framesVerified, result.framesReceived, "terminal frames verified in order");
assert.equal(result.updates, updates);
const allocations = { slotRecordObjects: 0, markdownInstancesCreated: 0, spacerInstancesCreated: 0, textInstancesCreated: 0 };
// One revision check and one transformed tail per update.
verifyBenchmarkCounts({
	...allocations, updateContentCalls: updates, contentScans: updates, requestRenderCalls: updates, modeReads: 2 * updates,
}, result.metrics);
verifyBenchmarkCounts({ rawUpdates: updates, coalescedUpdates: updates - 1, deliveries: 1 }, result.fullObserverChain);
assert.equal(tui.structuralGate.childrenIdentityStable, true);
verifyBenchmarkCounts({
	...allocations, updates: structuralUpdates, updateContentCalls: structuralUpdates, mapIdentityCount: 2,
}, tui.structuralGate);
verifyBenchmarkCounts({ spacerHwm: 1000, spacersAfterShrink: 2, spacersAfterFinal: 0, currentSpacers: 0 }, tui.spacerLifecycle);
console.log(JSON.stringify({ commit: stream.commit, stream: stream.metrics, tui: result.metrics, framesReceived: result.framesReceived, framesVerified: result.framesVerified, observer: result.fullObserverChain }));
