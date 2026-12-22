import { Session } from "node:inspector/promises";
import { PerformanceObserver } from "node:perf_hooks";
import { now } from "./workload.mjs";

// Pair the Windows timer request in each process with the measured lifetime.
export async function highResolution() {
	if (process.platform !== "win32") return () => {};
	const { default: koffi } = await import("koffi");
	const dll = koffi.load("winmm.dll");
	const begin = dll.func("unsigned int __stdcall timeBeginPeriod(unsigned int period)");
	const end = dll.func("unsigned int __stdcall timeEndPeriod(unsigned int period)");
	if (begin(1)) throw Error("Timer resolution unavailable");
	return () => { if (end(1)) throw Error("Timer resolution reset failed"); };
}

export class Profile {
	async start() {
		this.session = new Session();
		this.session.connect();
		await this.session.post("Profiler.enable");
		await this.session.post("Profiler.setSamplingInterval", { interval: 1000 });
		await this.session.post("Profiler.start");
		await this.session.post("HeapProfiler.startSampling", { samplingInterval: 32768,
			includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	}
	async stop() {
		const s = this.session;
		try {
			const { profile } = await s.post("Profiler.stop");
			const { profile: heap } = await s.post("HeapProfiler.stopSampling");
			const cpu = new Map(), sites = new Map(), names = new Map();
			function key(frame) {
				return (frame.functionName || "anonymous") + "@" + frame.url.split("/").at(-1) + ":" + (frame.lineNumber + 1);
			}
			for (const node of profile.nodes) names.set(node.id, key(node.callFrame));
			for (let i = 1; i < profile.samples.length; i++) {
				const name = names.get(profile.samples[i]);
				if (!name.startsWith("(idle)")) cpu.set(name, (cpu.get(name) ?? 0) + profile.timeDeltas[i]);
			}
			let bytes = 0;
			function visit(node) {
				if (node.selfSize) {
					const name = key(node.callFrame);
					sites.set(name, (sites.get(name) ?? 0) + node.selfSize);
					bytes += node.selfSize;
				}
				for (const next of node.children ?? []) visit(next);
			}
			visit(heap.head);
			const top = table => [...table].sort((a, b) => b[1] - a[1]).slice(0, 8);
			return { bytes, sites: top(sites), selfUs: top(cpu) };
		} finally { s.disconnect(); }
	}
}

// Per-isolate measurements. Each sampled process records its own timeline, never
// a sum of independently occurring V8 peaks. arrayBuffers is included in external.
export class Isolate {
	samples = [];
	gcCount = 0;
	gcMs = 0;
	sample = () => {
		const m = process.memoryUsage();
		this.samples.push([now(), m.heapUsed, m.external, m.arrayBuffers]);
	};
	begin(sampled) {
		this.cpu = process.cpuUsage();
		this.samples.length = 0;
		this.gcCount = this.gcMs = 0;
		if (sampled) {
			this.observer = new PerformanceObserver(list => {
				for (const entry of list.getEntries()) { this.gcMs += entry.duration; this.gcCount++; }
			});
			this.observer.observe({ entryTypes: ["gc"] });
			this.sample();
			this.timer = setInterval(this.sample, 25);
		}
	}
	end() {
		if (this.timer) {
			clearInterval(this.timer);
			this.observer.disconnect();
			this.observer = this.timer = undefined;
			this.sample();
		}
		const { user, system } = process.cpuUsage(this.cpu);
		const samples = this.samples;
		this.samples = [];
		return { pid: process.pid, cpuUs: user + system, gcCount: samples.length ? this.gcCount : null,
			gcMs: samples.length ? this.gcMs : null, samples };
	}
}

// Phase-owned handles, closed before children exit. PROCESS_MEMORY_COUNTERS_EX
// on Win64 has WorkingSetSize at 16 and PrivateUsage (commit) at 72.
export async function windowsMeter() {
	if (process.platform !== "win32" || process.arch !== "x64") throw Error("This sampling manifest requires Windows x64");
	const { default: koffi } = await import("koffi");
	const kernel = koffi.load("kernel32.dll");
	const open = kernel.func("void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)");
	const read = kernel.func("int __stdcall K32GetProcessMemoryInfo(void *handle, void *data, uint32_t size)");
	const close = kernel.func("int __stdcall CloseHandle(void *handle)");
	return processMeter(open, read, close);
}

export function processMeter(open, read, close) {
	const counters = Buffer.alloc(80);
	counters.writeUInt32LE(80);
	const handles = new Map();
	let timer, peak, rss, n, maxSpan, failure;
	function scan() {
		const start = now();
		let sum = 0, working = 0;
		for (const handle of handles.values()) {
			if (!read(handle, counters, 80)) throw Error("Incomplete process memory sample");
			sum += Number(counters.readBigUInt64LE(72));
			working += Number(counters.readBigUInt64LE(16));
		}
		maxSpan = Math.max(maxSpan, now() - start);
		peak = Math.max(peak, sum);
		rss = Math.max(rss, working);
		n++;
		return sum;
	}
	function tick() {
		try { scan(); }
		catch (error) {
			failure = error;
			clearInterval(timer);
		}
	}
	function release() {
		clearInterval(timer);
		timer = failure = undefined;
		for (const handle of handles.values()) close(handle);
		handles.clear();
	}
	function join(pid) {
		if (handles.has(pid)) throw Error("Duplicate PID");
		const handle = open(0x1000, 0, pid);
		if (!handle) throw Error("Cannot sample owned process");
		handles.set(pid, handle);
	}
	return {
		begin(pid = process.pid) {
			if (handles.size) throw Error("Memory sample already active");
			peak = rss = n = maxSpan = 0;
			try {
				join(pid);
				timer = setInterval(tick, 10);
				return scan();
			} catch (error) {
				release();
				throw error;
			}
		},
		join,
		end() {
			try {
				if (failure) throw failure;
				const current = scan();
				return { peak, rss, current, n, maxSpan, processes: handles.size };
			} finally { release(); }
		},
	};
}
