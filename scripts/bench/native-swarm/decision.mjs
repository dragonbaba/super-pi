import assert from "node:assert/strict";
import { rounds, members, frames, eventsPerSlot } from "./workload.mjs";

function median(values) {
	const sorted = Float64Array.from(values).sort();
	return sorted[sorted.length >> 1];
}

// In every slot compare actual output, including the cold run and control
// without streams. Process IDs, timestamps and coalescing cadence may differ.
export function coverage(r) {
	function flow(stage) {
		const inputs = stage.value.inputs;
		assert.equal(inputs.length, members);
		return inputs.map(x => {
			assert.equal(x.inputs, frames * eventsPerSlot);
			assert.equal(x.coalesced + x.delivered, x.received);
			return [x.id, x.bytes, x.check, x.received];
		});
	}
	function frame(f) {
		assert.equal(f.writes, frames);
		return [f.hash, f.bytes, f.layout, f.visits, f.selection, f.overlays];
	}
	assert.equal(r.R8.value.overlap.length, members);
	assert.ok(r.R8.value.overlap.every(x => x >= .9));
	assert.deepEqual(frame(r.solo.value), frame(r.R8.value));
	assert.deepEqual(flow(r.R2), flow(r.R8));
	assert.equal(r.R5.value.replays, 0);
	assert.equal(r.R6.length, 3);
	assert.equal(r.R7.length, 5);
	if (r.kind === "B") {
		const pids = r.warm.child.map(p => p.pid);
		assert.equal(new Set(pids).size, members);
		for (const stage of [r.R2, r.R3, r.R4, r.R5, r.R8]) assert.deepEqual(stage.child.map(p => p.pid), pids);
	}
	return {
		reads: Object.values(r.R1).map(x => x.value.results),
		flow: flow(r.R2), authorizations: r.R3.value.authorized, readsCompleted: r.R3.value.completed,
		order: r.R3.value.order, wake: r.R4.value.calls, pairs: r.R5.value.resumedPairs,
		released: r.R6.map(x => x.retained), transitions: r.R7.map(x => [x.value.action, x.value.publish]),
		frames: frame(r.R8.value), open: frame(r.panel.open), closed: frame(r.panel.closed),
	};
}

export function decide(calibration, comparison) {
	const rows = {};
	function metric(name, sample, get, absolute, relative, polarity = 1) {
		const bb = calibration[sample], ab = comparison[sample];
		assert.equal(bb.length, rounds);
		assert.equal(ab.length, rounds);
		const a = ab.map(pair => get(pair[0])), b = ab.map(pair => get(pair[1]));
		const ma = median(a), mb = median(b);
		const noise = Math.max(sample === "sample" ? 1 : 0.0001,
			3 * median(bb.map(([l, r]) => Math.abs(get(l) - get(r)))));
		const limit = Math.max(absolute, relative * Math.max(mb, 0));
		const diff = (ma - mb) * polarity;
		assert.ok([ma, mb, noise, diff].every(Number.isFinite));
		const verdict = noise >= limit ? "noisy" : diff > limit ? "reject" : diff > noise ? "retest" : "pass";
		rows[name] = { a, b, ma, mb, noise, limit, diff, verdict };
	}
	for (const key of ["render", "input", "loop"]) {
		metric(key + "95", "time", r => r.R8.value[key].p95, 1, .10);
		metric(key + "99", "time", r => r.R8.value[key].p99, 2, .15);
	}
	for (const id of ["R2", "R3"]) metric(id, "time", r => r[id].value.rate, 0, .10, -1);
	for (const field of ["reject", "drained"]) {
		metric(field, "time", r => Math.max(...r.R7.map(x => x.value[field])), 5, .15);
	}
	for (const stage of ["1", "4", "8", "cycle"]) {
		const parts = r => stage === "cycle" ? r.R6 : [r.R1[stage]];
		metric("peak-" + stage, "sample", r => Math.max(...parts(r).map(x => x.memory.peak)), 0, .10);
		metric("heap-" + stage, "sample", r => Math.max(...parts(r).map(x => x.heapDelta)), 4194304, .10);
		metric("private-" + stage, "sample", r => Math.max(...parts(r).map(x => x.privateDelta)), 4194304, .10);
	}
	return rows;
}
