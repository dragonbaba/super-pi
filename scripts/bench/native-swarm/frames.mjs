import assert from "node:assert/strict";
import { createFixture, NoopTerminal } from "../tui-frame-allocations.ts";
import { frames, interval, now, quantiles, slotsPerSegment, warmup } from "./workload.mjs";

class Sink extends NoopTerminal {
	reset() { this.writes = 0; this.hash = 0; this.completed = 0; }
	writeFrame(data, generation) {
		// Consume each code unit once, never copy the terminal string for a digest.
		let hash = this.hash | 0;
		for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data.charCodeAt(i), 16777619);
		this.hash = hash;
		this.writes++;
		super.writeFrame(data, generation);
		this.completed = now();
	}
}

// Fixed open-loop input clock. Do not reset deadlines to the previous completion.
export class Frames {
	terminal = new Sink(120, 40);
	view = createFixture("production-alt", frames, 120, 40, "mixed", this.terminal);
	starts = new Float64Array(frames);
	ends = new Float64Array(frames);
	cpu = new Float64Array(frames);
	admission = new Float64Array(frames);
	latency = new Float64Array(frames);
	loop = new Float64Array(frames);
	end = Promise.withResolvers();
	constructor() {
		for (let i = 0; i < warmup; i++) this.paint(i);
		this.reset();
	}
	reset() {
		this.view.instrumentation.reset();
		this.terminal.reset();
		this.index = this.missed = this.peak = 0;
	}
	paint(i) {
		this.view.scrollView.scrollBy(i % 2 ? 1 : -1);
		this.view.advanceActive();
		this.view.tui.renderNow();
	}
	drive = () => {
		try {
			const at = now();
			if (at < this.origin) return;
			const due = Math.min(frames, Math.floor((at - this.origin) / interval) + 1);
			this.peak = Math.max(this.peak, due - this.index);
			while (this.index < due) {
				const i = this.index++, planned = this.origin + i * interval;
				const start = this.starts[i] = now();
				this.loop[i] = at - planned;
				this.admission[i] = start - planned;
				this.view.scrollView.scrollBy(i % 2 ? 1 : -1);
				this.view.advanceActive();
				const render = now();
				this.view.tui.renderNow();
				const completed = this.ends[i] = this.terminal.completed;
				if (completed < render) throw Error("Missing frame completion at " + i);
				this.cpu[i] = completed - render;
				this.latency[i] = completed - planned;
				if (this.latency[i] > interval) this.missed++;
			}
			if (this.index === frames) { clearInterval(this.timer); this.end.resolve(); }
		} catch (error) { clearInterval(this.timer); this.end.reject(error); }
	};
	run(origin) {
		this.origin = origin;
		this.timer = setInterval(this.drive, interval);
		return this.end.promise;
	}
	counters() {
		const m = this.view.instrumentation.snapshot();
		assert.equal(this.terminal.writes, frames);
		assert.equal(m.frameStringsGenerated, frames);
		assert.equal(m.physicalTerminalFrameWrites, frames);
		assert.equal(m.terminalBytes, m.frameStringUtf8BytesGenerated);
		assert.equal(m.completedItemRenders + m.fullHistoryFallbacks + m.terminalFramesReplaced +
			m.terminalFrameWriteErrors + m.activeFrameUtf8Bytes + m.pendingFrameUtf8Bytes, 0);
		assert.ok(m.selectionRowsVisited > 0 && m.overlayRenders > 0 && m.terminalFrameQueueHighWaterMark <= 2);
		return { writes: this.terminal.writes, hash: this.terminal.hash, bytes: m.terminalBytes,
			visits: m.viewportItemVisits, layout: m.altLayoutNodesVisited, overlays: m.overlayRenders,
			selection: m.selectionRowsVisited, queue: m.terminalFrameQueueHighWaterMark };
	}
	report(feeds, drained) {
		const end = this.ends.at(-1);
		const overlap = feeds.map(feed => {
			assert.ok(feed.first < end && feed.last > this.starts[0]);
			let hit = 0;
			for (let i = 0; i < feed.segments.length; i++) {
				// Compare actual activity spans of corresponding 250-frame windows.
				const from = i ? feed.segments[i - 1] : feed.first;
				if (from < this.ends[(i + 1) * slotsPerSegment - 1] && feed.segments[i] > this.starts[i * slotsPerSegment]) hit++;
			}
			const ratio = hit / feed.segments.length;
			assert.ok(ratio >= 0.9, "Insufficient concurrent stream overlap");
			return ratio;
		});
		return { ...this.counters(), overlap, render: quantiles(this.cpu), admission: quantiles(this.admission),
			loop: quantiles(this.loop), input: quantiles(this.latency), missed: this.missed,
			peak: this.peak, drain: Math.max(0, drained - end), span: end - this.origin };
	}
	panelProxy() {
		const lines = ["offline member", "waiting"];
		const panel = this.view.tui.showOverlay({ render: () => lines, invalidate() {} }, { width: 24, row: 14, col: 4 });
		const run = () => {
			this.reset();
			for (let i = 0; i < frames; i++) {
				const t = now();
				this.paint(i);
				this.cpu[i] = this.terminal.completed - t;
			}
			return { ...this.counters(), duration: quantiles(this.cpu) };
		};
		const open = run();
		panel.hide();
		return { open, closed: run() };
	}
	async close() {
		clearInterval(this.timer);
		await this.view.tui.dispose({ preserveScreen: true });
		const l = this.view.getAltLayoutRetainedReferenceCounts();
		const c = this.view.getAltCompositionRetainedReferenceCounts();
		assert.equal(l.components + l.lines + l.sources + l.cachedRows + c.overlayLineReferences + c.selectionPointReferences, 0);
	}
}
