import { Session } from "node:inspector/promises";
import { PerformanceObserver } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";

type SamplingNode = {
	callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
	selfSize: number;
	children?: SamplingNode[];
};
type AllocationSite = { bytes: number; functionName: string; url: string; line: number; column: number };

export function allocationSites(head: SamplingNode): { sampledBytes: number; top: AllocationSite[] } {
	const sites = new Map<string, AllocationSite>();
	let sampledBytes = 0;
	const pending = [head];
	while (pending.length > 0) {
		const node = pending.pop()!;
		if (node.selfSize > 0) {
			sampledBytes += node.selfSize;
			const frame = node.callFrame;
			const key = `${frame.url}\0${frame.lineNumber}\0${frame.columnNumber}\0${frame.functionName}`;
			const existing = sites.get(key);
			if (existing) existing.bytes += node.selfSize;
			else sites.set(key, {
				bytes: node.selfSize,
				functionName: frame.functionName || "(anonymous)",
				url: frame.url,
				line: frame.lineNumber + 1,
				column: frame.columnNumber + 1,
			});
		}
		if (node.children) for (const child of node.children) pending.push(child);
	}
	return { sampledBytes, top: [...sites.values()].sort((left, right) => right.bytes - left.bytes).slice(0, 20) };
}

function percentile(sorted: readonly number[], ratio: number): number {
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))] ?? 0;
}

export function distribution(values: readonly number[]) {
	const sorted = values.slice().sort((a, b) => a - b);
	return {
		firstMs: values[0], p50Ms: percentile(sorted, 0.5), p95Ms: percentile(sorted, 0.95),
		p99Ms: percentile(sorted, 0.99), maxMs: sorted.at(-1), over16Ms: sorted.filter(ms => ms > 16).length,
	};
}

// Each sample is one synchronous operation (or a documented batch). Setup, forced GC,
// correctness oracles and hashing stay outside the measured loop.
export async function measureSteps(count: number, step: (index: number) => void, sample: boolean) {
	const times = new Array<number>(count);
	const inspector = sample ? new Session() : undefined;
	let gcCount = 0, gcMs = 0;
	const observer = new PerformanceObserver(list => {
		for (const entry of list.getEntries()) {
			gcCount++;
			gcMs += entry.duration;
		}
	});
	try {
		inspector?.connect();
		await inspector?.post("HeapProfiler.enable");
		globalThis.gc!();
		const heapBefore = process.memoryUsage().heapUsed;
		let observedPeakHeapBytes = heapBefore;
		await inspector?.post("HeapProfiler.startSampling", {
			samplingInterval: 8192, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
		});
		observer.observe({ entryTypes: ["gc"] });
		const start = process.cpuUsage();
		for (let i = 0; i < count; i++) {
			const t = performance.now();
			step(i);
			times[i] = performance.now() - t;
			observedPeakHeapBytes = Math.max(observedPeakHeapBytes, process.memoryUsage().heapUsed);
		}
		const cpu = process.cpuUsage(start);
		const profile = await inspector?.post("HeapProfiler.stopSampling");
		await setImmediate();
		await setImmediate();
		observer.disconnect();
		globalThis.gc!();
		const heapAfter = process.memoryUsage().heapUsed;
		return {
			count, ...distribution(times), cpuMs: (cpu.user + cpu.system) / 1000, gcCount, gcMs,
			heapBefore, observedPeakHeapBytes, heapAfter, liveHeapDeltaBytes: heapAfter - heapBefore,
			allocation: profile ? allocationSites(profile.profile.head) : null,
		};
	} finally {
		observer.disconnect();
		inspector?.disconnect();
	}
}
