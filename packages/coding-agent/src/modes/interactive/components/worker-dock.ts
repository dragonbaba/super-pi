import { stripTerminalSequences, truncatePanelText, visibleWidth, type TUI } from "@super-pi/tui";
import { executing, WORKER_REFRESH_MS as normalMs, type QueueReason, type ToolWait, type WorkerActivity, type WorkerBlocker, type WorkerCoverage, type WorkerPhase, type WorkerRow } from "../../../core/tasks/worker-activity.ts";
import { theme } from "../theme/theme.ts";

/** A past coverage check describes registered facts only, never acceptance or delivery. */
export function coverageLabel(facts: WorkerCoverage): string {
	if (facts.total === undefined) return "条件待核对";
	let text = facts.total ? "上次覆盖 " + facts.covered + "/" + facts.total : "暂无有效条件";
	if (facts.unmapped) text += " · 未关联要求 " + facts.unmapped;
	if (facts.reviews) text += " · 待补审 " + facts.reviews;
	return text + " · 验收待确认";
}

const phases: Record<WorkerPhase, string> = {
	queued: "排队", starting: "启动", working: "工作", review: "审查", repair: "返修", waiting: "待命",
	blocked: "阻塞", quota: "额度不足", sleeping: "休眠", stopping: "停止中", stopped: "已停止", done: "完成", failed: "失败",
	reassigned: "已接管", recovered: "已恢复",
};
export const blockerLabels: Readonly<Record<WorkerBlocker, string>> = {
	context_limit: "上下文已满", approval: "等待审批", dispute: "等待裁决", verification: "等待验证",
	repair: "返修中断", peer_stall: "派工停滞", worker: "等待协调者",
};
export const queueLabels: Readonly<Record<QueueReason, string>> = {
	dependency: "等待前置任务", workspace: "等待工作区", route: "模型并发已满",
	capacity: "团队并发已满", resident: "驻留已满", draining: "等待进程退出",
};
const relaxedMs = 15_000, longRunMs = 300_000;
const toolWaitLabels: Record<ToolWait, string> = {
	file: "等待文件操作", command: "等待独占命令", read: "等待读取结束", write: "等待写入结束",
};
const unsafe = /[\p{Cc}\p{Bidi_Control}]/gu;

function clock(ms: number): string {
	const seconds = Math.floor(Math.max(ms, 0) / 1000);
	const minutes = Math.floor(seconds / 60);
	return (minutes >= 60 ? Math.floor(minutes / 60) + ":" : "") +
		String(minutes % 60).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
}

function memberName(row: WorkerRow): string {
	return truncatePanelText(stripTerminalSequences(row.name).replace(unsafe, ""), 18);
}

function detail(row: WorkerRow): string {
	return memberName(row) + " " + phases[row.phase] + " ";
}

/** One owner in the fixed input dock. Only two visible member references and one cached frame. */
export class WorkerDock {
	private readonly ui: TUI;
	private activity?: WorkerActivity;
	private team = false;
	private first?: WorkerRow;
	private second?: WorkerRow;
	private firstText = "";
	private secondText = "";
	private timer?: ReturnType<typeof setInterval>;
	private interval = 0;
	private width = 0;
	private tall = false;
	private frame?: string[];
	private revision = -1;
	private bucket = -1;
	private readonly blank = [""];
	private readonly collapsed: string[] = [];
	private hidden = false;
	private label = "";
	private prefix = "";
	private work = 0;
	private suffix = "";
	private alert = false;
	private disposed = false;
	constructor(ui: TUI) { this.ui = ui; }

	bind(activity: WorkerActivity | undefined, team: boolean): void {
		if (this.disposed || this.activity === activity) return;
		this.clear();
		this.team = team;
		this.activity = activity;
		if (activity) activity.changed = this.changed;
		this.ui.requestRender();
	}
	private readonly changed = (): void => {
		if (this.activity?.closed) this.clear();
		else if (!this.activity?.running && !this.activity?.verifying) this.stopTimer();
		this.ui.requestRender();
	};
	private stopTimer(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.interval = 0;
	}
	private readonly tick = (): void => {
		const a = this.activity;
		if (!a || this.hidden || this.ui.hasOverlay() || this.ui.terminal.rows < 7 || !a.running && !a.verifying) {
			this.stopTimer();
			return;
		}
		const now = performance.now();
		// Streaming or input may already have painted this interval.
		if (this.frame && this.bucket !== this.timeBucket(now - a.started)) {
			this.frame = undefined;
			this.ui.requestRender();
		}
	};
	private timeBucket(elapsed: number): number {
		return elapsed < longRunMs ? Math.floor(elapsed / normalMs) : longRunMs / normalMs + Math.floor((elapsed - longRunMs) / relaxedMs);
	}
	private syncTimer(period: number): void {
		if (period === this.interval) return;
		this.stopTimer();
		if (period) {
			this.interval = period;
			this.timer = setInterval(this.tick, period).unref();
		}
	}
	suspend(): void { this.hidden = true; this.stopTimer(); }
	resume(): void { this.hidden = false; this.invalidate(); }
	clear(): void {
		this.stopTimer();
		if (this.activity?.changed === this.changed) this.activity.changed = undefined;
		this.first = this.second = this.activity = this.frame = undefined;
		this.firstText = this.secondText = this.prefix = this.label = this.suffix = "";
		this.revision = this.bucket = -1;
	}
	dispose(): void { this.clear(); this.disposed = true; }
	invalidate(): void { this.frame = undefined; }
	get timed(): boolean { return this.timer !== undefined; }

	/** Recompute the preview only at a state transition. Ticks never walk the roster. */
	private select(a: WorkerActivity): void {
		const waiting = a.toolWaitWorker ? a.rows.get(a.toolWaitWorker) : undefined;
		this.first = waiting;
		this.second = undefined;
		if (a.running) for (const row of a.rows.values()) {
			if (row === waiting || !executing(row.phase)) continue;
			if (!this.first) this.first = row;
			else { this.second = row; break; }
		}
		this.firstText = waiting ? memberName(waiting) + " " + a.toolWaitName + " 已等 " : this.first ? detail(this.first) : "";
		this.secondText = this.second ? detail(this.second) : "";
		const c = a.counts;
		this.label = this.team ? "团队" : "子代理";
		this.work = a.running + c.starting + c.queued;
		this.prefix = this.work ? this.label + " " + a.running + "/" + this.work + (a.toolWait ? " 已启动" : " 工作中") :
			this.team && !a.rows.size && !a.resident ? "团队 · 已开启" : this.label;
		let blocked = 0, firstBlock: WorkerRow | undefined, firstFailure: WorkerRow | undefined;
		if (c.blocked || c.failed && this.team) for (const row of a.rows.values()) {
			if (row.phase === "failed" && row.issue) {
				firstFailure ??= row;
				if (!c.blocked) break;
			}
			if (row.phase !== "blocked" || row.blocker === "verification") continue;
			firstBlock ??= row;
			blocked++;
		}
		this.alert = !!(a.paused || blocked || c.quota || c.failed || a.slow);
		let text = "";
		if (a.paused) text = " · 自动汇报暂停";
		if (c.quota) text += " · 额度不足 " + c.quota;
		if (c.failed) text += " · 失败 " + c.failed;
		if (firstFailure?.issue) text += " · " + memberName(firstFailure) + " " +
			truncatePanelText(stripTerminalSequences(firstFailure.issue).replace(unsafe, " "), 26);
		if (c.reassigned) text += " · 已接管 " + c.reassigned;
		if (firstBlock) {
			const issue = firstBlock.issue && truncatePanelText(stripTerminalSequences(firstBlock.issue).replace(unsafe, " ").trim(), 38);
			text += " · 阻塞 " + blocked + " · " + memberName(firstBlock) + " " + (issue || blockerLabels[firstBlock.blocker ?? "worker"]);
		}
		if (a.slow) {
			for (const row of a.rows.values()) {
				if (!row.slow) continue;
				text += " · " + memberName(row) + (row.stalled ? " 输出暂停" : row.issue ? " 等待首个输出" : " 响应较慢");
				if (row.issue) text += " · " + truncatePanelText(stripTerminalSequences(row.issue).replace(unsafe, ""), 22);
				if (a.slow > 1) text += " +" + (a.slow - 1);
				break;
			}
		}
		if (a.verifying) text += " · 执行验证";
		else if (a.checks) text += " · 待验证 " + a.checks;
		else if (!text && c.repair) text = " · 返修中";
		else if (!text && c.review) text = " · 审查中";
		const idle = !this.work && !text && !a.toolWait && !c.stopping;
		if (this.team && (a.resident || this.work)) text += " · 驻留 " + a.resident;
		if (c.starting) text += " · 启动 " + c.starting;
		if (a.toolWait) {
			text += " · 工具排队 " + a.toolWaitCount + " · ";
			if (!a.toolWaitWorker && a.toolWaitName) text += "主控 " + a.toolWaitName + " ";
			const owner = a.commandOwner && a.rows.get(a.commandOwner);
			text += owner && a.commandTool ? "等待 " + memberName(owner) + " 的 " + a.commandTool : toolWaitLabels[a.toolWait];
		}
		if (c.queued) {
			text += " · 排队 " + c.queued;
			for (const row of a.rows.values()) {
				if (row.phase !== "queued" || !row.queueReason) continue;
				text += " · " + memberName(row) + " " + queueLabels[row.queueReason];
				break;
			}
		}
		if (this.work && c.waiting) text += " · 待命 " + c.waiting;
		if (this.work && c.sleeping) text += (this.team ? " · 当前休眠 " : " · 休眠 ") + c.sleeping;
		if (this.work && c.done) text += (this.team ? " · 累计完成 " : " · 完成 ") + c.done;
		if (this.work && c.recovered) text += " · 已恢复 " + c.recovered;
		if (c.stopping || this.work && c.stopped) text += " · 停止 " + (c.stopped + c.stopping);
		if (this.team && a.coverage) {
			const coverage = coverageLabel(a.coverage);
			if (idle) {
				this.prefix = this.label + " · " + coverage + text;
				text = "";
			} else text += " · " + coverage;
		}
		this.suffix = text;
		this.revision = a.revision;
	}
	render(width: number): string[] {
		const a = this.activity;
		const height = this.ui.terminal.rows;
		if (!a || !this.team && !a.pending || height < 7 || width < 1) {
			this.stopTimer();
			this.first = this.second = this.frame = undefined;
			this.firstText = this.secondText = this.prefix = this.suffix = "";
			this.revision = -1;
			return this.blank;
		}
		const live = a.running > 0 || a.verifying;
		const tall = height >= 15 && width >= 48;
		const timed = live && !this.hidden && !this.ui.hasOverlay();
		// Stable frames do not read a clock. A tick, transition, resize or visibility change invalidates them.
		if (this.frame && width === this.width && tall === this.tall && this.revision === a.revision && timed === this.timed)
			return this.frame;
		this.width = width;
		this.tall = tall;
		if (!live && this.team && a.rows.size && !a.coverage && !a.unfinished && !a.counts.failed && !a.counts.reassigned && !a.paused) {
			this.stopTimer();
			this.first = this.second = undefined;
			this.firstText = this.secondText = this.prefix = this.suffix = "";
			this.revision = a.revision;
			return this.frame = this.collapsed;
		}
		const now = live ? performance.now() : a.updated;
		const elapsed = now - a.started;
		this.syncTimer(timed ? elapsed < longRunMs ? normalMs : relaxedMs : 0);
		if (this.revision !== a.revision) this.select(a);
		this.bucket = this.timeBucket(elapsed);
		const time = this.work || a.verifying ? " · " + clock(elapsed) : "";
		const icon = this.alert ? "! " : live ? "● " : "○ ";
		const color = this.alert ? "warning" : live ? "accent" : "muted";
		let title = icon + this.prefix + this.suffix;
		const available = width - visibleWidth(time);
		if (visibleWidth(title) > available) {
			if (this.work) title = icon + this.label + " " + a.running + "/" + this.work + this.suffix;
			else if (this.team && a.coverage && !this.suffix) title = icon + coverageLabel(a.coverage);
			title = truncatePanelText(title, Math.max(1, available), a.coverage ? "…" : undefined);
		}
		const lines = [theme.fg(color, available < 9 ? truncatePanelText(icon + this.label, width) : title + time)];
		if (tall && this.first) {
			let line = "  " + this.firstText + clock(a.toolWaitWorker ? now - a.toolWaitSince : this.first.clock.elapsed(now));
			if (this.second) line += "   " + this.secondText + clock(this.second.clock.elapsed(now));
			if (a.running > 2) line += "   +" + (a.running - 2);
			lines.push(theme.fg("muted", truncatePanelText(line, width)));
		}
		return this.frame = lines;
	}
}
