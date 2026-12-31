import {
	DialogPages, getKeybindings, Input, isKeyRelease, isKeyRepeat, matchesKey, PasteBuffer,
	RELEASE_COMPONENT_RENDER_CACHE, truncatePanelText, visibleWidth, type TUI,
} from "@super-pi/tui";
import { createMenuNavigator, focusRow, handleSearchInput, safeMenuText } from "@super-pi/tui-kit/panel";
import type { Submission } from "../../../core/swarm/board.ts";
import type { SwarmTeam, TeamView } from "../../../core/swarm/team.ts";
import { POST_BYTES } from "../../../core/swarm/protocol.ts";
import { theme } from "../theme/theme.ts";
import { menuHeight, panelRule } from "./menu-panel.ts";
import { blockerLabels, coverageLabel, queueLabels } from "./worker-dock.ts";

type Screen = "members" | "timeline" | "steer" | "kill";
type Row = ReturnType<SwarmTeam["inspect"]>;
const MAX_EVENTS = 64;
const PREVIEW = 192;
const bidi = /\p{Bidi_Control}/gu;
const empty: string[] = [];
function plain(value: string): string { return safeMenuText(value).replace(bidi, ""); }

type ReviewState = ReturnType<SwarmTeam["reviewState"]>;
const reviewLabels = { pending: "待补审", reviewed: "已补审", stale: "补审已过期", unavailable: "补审报告已失效" };

function reviewSummary(team: SwarmTeam, row: Row, state: ReviewState): string {
	const proof = state && team.reviewProof(row.reviewId!);
	return (state ? reviewLabels[state] + "  " : "") + "原审查未执行，前置成员 " + plain(row.skippedFor!) + " 当时未完成" +
		(proof ? "\n补审记录 · 版本 " + proof.epoch + "  " + plain(proof.reviewer) : "");
}

function summary(row: Row, recent?: string): string {
	if (row.visibility === "blind" && !row.submission) return "盲测尚未揭示";
	const fault = row.diagnostic;
	const missed = row.skippedReview ? "未执行审查 " + plain(row.skippedReview) + "\n" : "";
	if (fault || row.replacedBy || row.recoveryEvidence) {
		const phase = fault?.phase === "after-ready-note" ? "交接消息已送达 · " : fault?.phase === "after-tools" ? "工具返回后 · " :
			fault?.phase === "initial" ? "本轮首个请求 · " : "";
		const history = fault ? (fault.httpStatus ? "HTTP " + fault.httpStatus + " · " : "") +
			(fault.code ? plain(fault.code) + " · " : "") + phase + (fault.historyLimit ? "历史超出保留上限 · " : "") +
			"请求配置 " + fault.transport + " · 最多重试 " + fault.maxRetries : "";
		return missed + (row.issue ? plain(row.issue) + "\n" : "") + (row.replacedBy ? "接管成员 " + plain(row.replacedBy) + "\n" : "") +
			(row.recoveryEvidence ? plain(row.recoveryEvidence) + "\n" : "") + history;
	}
	const detail = row.submission?.expired ? "报告正文已过期" :
		row.issue ? plain(row.issue) : row.submission?.text ? plain(row.submission.text) : recent ?? "暂无公开结论";
	return missed ? missed + detail : detail;
}

function label(row: Row): string {
	if (row.queueReason) return queueLabels[row.queueReason];
	if (row.response === "stopping") return "正在中止请求";
	if (row.slow) return row.response === "stalled" ? "输出暂停" : row.response === "awaiting" ? "等待首个输出" : "响应较慢";
	if (row.response === "streaming") return "正在接收输出";
	if (row.response === "awaiting") return "等待模型响应";
	if (row.recovery === "reassigned") return "已接管";
	if (row.recovery === "recovered") return "已恢复";
	if (row.failure) return row.failure;
	if (row.reason === "handed_off") return row.issue ? "主控待处理" : "已交回·未交卷";
	if (row.reason === "blocked") return blockerLabels[row.blocker ?? "worker"];
	return row.reason && row.reason !== "normal" ? row.reason : row.state;
}

function terminal(row: Row): boolean {
	return row.state === "killed" || row.state === "failed" || row.state === "completed" || row.state === "stopping";
}

function fit(value: string, width: number): string {
	return visibleWidth(value) <= width ? value : truncatePanelText(value, width);
}

/** Created for a single native overlay. No transcript, inbox cursor or timer. */
export class SwarmPanel implements TeamView {
	readonly guardPasteKeys = true;
	readonly selectionPaging = true;
	private readonly nav = createMenuNavigator<Screen>("members");
	private readonly paste = new PasteBuffer();
	private readonly pages = new DialogPages();
	private displayed?: Row;
	private displayedReview?: ReviewState;
	private readonly rows: Row[] = [];
	private readonly indices = new Map<string, number>();
	private readonly recent = new Map<string, string>();
	private readonly events: { at: number; line: string; compact: string }[] = [];
	private selected = 0;
	private offset = 0;
	private input?: Input;
	private blockerId?: string;
	private declining = false;
	private message = "";
	private team?: SwarmTeam;
	private tui?: TUI;
	private done?: () => void;
	private frame?: string[];
	private width = 0;
	private height = 0;
	private painted?: Screen;
	private paintedName?: string;
	private mounting = true;

	constructor(team: SwarmTeam, tui: TUI, done: () => void) {
		this.team = team;
		this.tui = tui;
		this.done = done;
		team.attach(this);
		this.mounting = false;
	}
	get batchEdits(): boolean { return !!this.input; }

	changed(name?: string): void {
		if (!this.team) return;
		if (name) {
			const row = this.team.inspect(name);
			const index = this.indices.get(name) ?? this.rows.length;
			const prior = this.rows[index];
			if (!prior) this.indices.set(name, index);
			this.rows[index] = row;
			if (prior?.state !== row.state || prior?.reason !== row.reason || prior?.submission !== row.submission) {
				const at = row.submission?.at ?? (this.mounting ? row.createdAt : Date.now());
				this.notice(at, name, "", this.mounting && !row.submission ? "joined" : label(row), row.submission?.text ?? "");
			}
		}
		this.refresh();
	}

	removed(name: string): void {
		const index = this.indices.get(name);
		if (index === undefined) return;
		this.indices.delete(name);
		this.recent.delete(name);
		const last = this.rows.pop()!;
		if (index < this.rows.length) {
			this.rows[index] = last;
			this.indices.set(last.name, index);
		}
		if (this.selected === index) {
			if (this.nav.current === "steer" || this.nav.current === "kill") this.back();
			this.selected = Math.min(index, Math.max(0, this.rows.length - 1));
			this.displayed = undefined;
			this.pages.reset();
		} else if (this.selected === this.rows.length) this.selected = index;
		this.refresh();
	}

	expired(item: Submission): void {
		const index = this.indices.get(item.name);
		if (index === undefined) return;
		const row = this.rows[index];
		row.submission = item;
		if (this.displayed !== row) {
			if (this.displayed?.reviewId && this.team?.reviewState(this.displayed.reviewId) !== this.displayedReview) this.refresh();
			return;
		}
		this.displayed = undefined;
		this.pages.reset();
		if (this.nav.current === "members") this.refresh();
	}

	notice(at: number, from: string, to: string, kind: string, text: string): void {
		if (!this.team) return;
		// Initial retained letters can arrive out of order. Never keep the source message or output.
		const events = this.events;
		let visible = this.nav.current === "timeline";
		let i = 0;
		while (i < events.length && events[i].at > at) i++;
		if (i === MAX_EVENTS) return;
		const time = new Date(at).toTimeString().slice(0, 8);
		const detail = kind + "  " + plain(text.slice(0, PREVIEW));
		const line = time + "  " + from + (to ? " → " + to : "") + "  " + detail;
		if (kind === "note" || kind === "resolved" || kind === "repair" || kind === "recheck" || kind === "verification_result") {
			const subject = kind === "verification_result" ? to : from;
			if (this.indices.has(subject)) {
				this.recent.set(subject, detail);
				if (this.displayed?.name === subject) {
					this.displayed = undefined;
					if (this.nav.current === "members") visible = true;
				}
			}
		}
		// Keep newest first, without allocating a splice result or retaining the evicted row.
		for (let j = Math.min(events.length, MAX_EVENTS - 1); j > i; j--) events[j] = events[j - 1];
		// Reuse the bounded preview. A timestamp and route alone can fill a narrow viewport.
		events[i] = { at, line, compact: text ? detail : line };
		if (visible) this.refresh();
	}

	private refresh(): void {
		if (!this.mounting && this.frame !== undefined) {
			this.frame = undefined;
			this.tui?.requestRender();
		}
	}
	invalidate(): void { this.frame = undefined; }
	close(): void {
		const done = this.done;
		this.dispose();
		done?.();
	}
	[RELEASE_COMPONENT_RENDER_CACHE](): void { this.dispose(); }
	dispose(): void {
		if (!this.team) return;
		this.team.detach(this);
		this.team = this.tui = this.done = this.input = this.frame = undefined;
		this.indices.clear();
		this.recent.clear();
		this.rows.length = this.events.length = 0;
		this.paste.clear();
		this.pages.reset();
		this.displayed = undefined;
		this.message = "";
		this.paintedName = undefined;
		this.blockerId = undefined;
	}

	acceptPaste(text: string): void {
		if (!this.input) return;
		if (text.length + this.input.getValue().length > POST_BYTES) {
			this.message = "粘贴内容过长，请重新输入";
			this.input.setValue("");
		} else {
			this.message = "";
			this.input.acceptPaste(plain(text));
		}
		this.refresh();
	}

	private back(): void {
		if (this.nav.apply({ kind: "back" }) === "closed") return this.close();
		this.message = "";
		this.input = undefined;
		this.blockerId = undefined;
		this.declining = false;
		this.offset = 0;
		this.painted = undefined;
	}

	private confirm(row: Row): void {
		const team = this.team!;
		if (terminal(row)) { this.back(); this.message = "成员已结束"; return; }
		try {
			if (this.input) {
				const text = this.input.getValue().trim();
				if (!text || Buffer.byteLength(text) > POST_BYTES) { this.message = "请填写 1–" + POST_BYTES + " 字节的纠偏消息"; return; }
				if (!team.wake.canWake) { this.message = "请先恢复 Swarm 任务"; return; }
				if (this.blockerId !== team.status(row.name).blockerId) {
					this.back();
					this.message = "待处理事项已变更，请重新核对";
					return;
				}
				if (this.blockerId) team.decide("resume", row.name, this.blockerId, text);
				else team.post({ kind: "work", to: row.name, text });
			} else team.kill(row.name);
			this.back();
			this.message = "已提交 · " + row.name;
		} catch (error) {
			this.message = error instanceof Error ? plain(error.message) : "操作未执行";
		}
	}

	handleInput(data: string): void {
		if (!this.team) return;
		data = this.paste.key(data, this);
		if (!data || isKeyRelease(data)) return;
		const keys = getKeybindings();
		const screen = this.nav.current;
		const row = this.rows[this.selected];
		const up = keys.matches(data, "tui.select.up"), down = keys.matches(data, "tui.select.down");
		const pgUp = keys.matches(data, "tui.select.pageUp"), pgDown = keys.matches(data, "tui.select.pageDown");
		if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
			if (!isKeyRepeat(data)) this.back();
		} else if (screen === "steer" || screen === "kill") {
			if (keys.matches(data, "tui.select.confirm")) {
				if (!isKeyRepeat(data) && this.painted === screen && this.paintedName === row.name &&
					this.height === menuHeight(this.tui!.terminal.rows)) this.confirm(row);
			} else if (this.input) {
				this.message = "";
				handleSearchInput(this.input, data);
				if (this.input.getValue().length > POST_BYTES) {
					this.input.setValue("");
					this.message = "纠偏消息超过上限，请重新输入";
				}
			}
		} else if (matchesKey(data, "tab") && !isKeyRepeat(data)) {
			this.message = "";
			if (screen === "timeline") this.back();
			else this.nav.apply({ kind: "to", screen: "timeline" });
		} else if (screen === "timeline") {
			const step = pgUp || pgDown ? Math.max(1, this.height - 4) : 1;
			if (pgUp || up) this.offset = Math.max(0, this.offset - step);
			if (pgDown || down) this.offset = Math.min(this.events.length - 1, this.offset + step);
		} else if (row) {
			this.message = "";
			if (up || down) {
				this.selected = Math.max(0, Math.min(this.rows.length - 1, this.selected + (down ? 1 : -1)));
				this.pages.reset();
				this.displayed = undefined;
			} else if (pgUp || pgDown) this.pages.move(pgDown);
			else if (!isKeyRepeat(data) && (matchesKey(data, "e") || matchesKey(data, "k"))) {
				const edit = matchesKey(data, "e");
				if (terminal(row)) this.message = "成员已结束";
				else if (edit && (row.visibility === "blind" || row.reason === "quota")) this.message = "该成员不能接收纠偏";
				else {
					if (edit) {
						const status = this.team!.status(row.name);
						if (status.blocker === "verification" && !status.blockerId) {
							this.message = "验证正在交接或执行，请等待结果";
							return this.refresh();
						}
						this.blockerId = status.blockerId;
						this.declining = status.blocker === "verification";
					}
					this.painted = undefined;
					this.nav.apply({ kind: "to", screen: edit ? "steer" : "kill" });
					if (edit) { this.input = new Input(); this.input.focused = true; }
				}
			}
		}
		this.refresh();
	}

	// Cache only the current viewport. Stable frames reuse the exact array and strings.
	render(width: number): string[] {
		if (!this.team || width < 1) return empty;
		const height = menuHeight(this.tui!.terminal.rows);
		const row = this.rows[this.selected];
		const review = row?.reviewId ? this.team.reviewState(row.reviewId) : undefined;
		if (review !== this.displayedReview) {
			this.displayedReview = review;
			this.displayed = undefined;
			this.frame = undefined;
		}
		if (this.frame && width === this.width && height === this.height) return this.frame;
		this.width = width;
		this.height = height;
		const lines: string[] = [];
		const screen = this.nav.current;
		this.painted = undefined;
		if (height < 6 || width < 22) {
			lines.push(truncatePanelText("放大窗口 · Esc 返回", width));
		} else {
			lines.push(theme.fg("accent", theme.bold(fit(" Swarm  /  " + (screen === "timeline" ? "时间线" : "成员") +
				"   " + this.rows.length + " 人   驻留 " + this.team.resident + "   版本 " + this.team.epoch, width))));
			const rule = panelRule(width);
			const facts = this.team.activity.coverage;
			lines.push(facts && (screen === "members" || screen === "timeline") ?
				theme.fg("muted", fit(coverageLabel(facts), width)) : rule);
			const capacity = height - 4;
			let hint = "↑↓ 成员  Tab 时间线  PgUp/Dn 证据  E 纠偏  K 终止  Esc 关闭";
			if (screen === "timeline") {
				this.offset = Math.max(0, Math.min(this.offset, this.events.length - capacity));
				for (let i = this.offset; i < this.events.length && i - this.offset < capacity; i++) {
					const event = this.events[i];
					lines.push(fit(width < 48 ? event.compact : event.line, width));
				}
				if (!this.events.length) lines.push("暂无活动");
				hint = "↑↓ 滚动  Tab 成员  Esc 返回  ·  最近 " + this.events.length + " 条";
			} else if (!row) lines.push("暂无成员");
			else if (screen === "steer" || screen === "kill") {
				const action = (this.declining ? "退回验证申请并唤醒 " : this.input ? "纠偏并唤醒 " : "确认终止 ") + row.name;
				lines.push(theme.fg("warning", truncatePanelText(action, width)));
				if (this.input) lines.push(this.input.render(width)[0]);
				hint = this.input ? "Enter 派发工作，可能产生费用  Esc 取消" : "Enter 确认终止  Esc 取消";
				if (visibleWidth(action) <= width) { this.painted = screen; this.paintedName = row.name; }
				else hint = "请放大窗口核对成员名";
			} else this.members(lines, row, width, capacity);
			lines.push(rule);
			lines.push(theme.fg(this.message ? "warning" : "muted", fit(this.message || hint, width)));
		}
		return this.frame = lines;
	}

	private members(lines: string[], row: Row, width: number, capacity: number): void {
		const left = width >= 84 ? Math.min(38, Math.floor(width / 3)) : 0;
		const roster = left ? capacity : Math.min(4, Math.max(1, Math.floor(capacity / 3)));
		const first = Math.max(0, Math.min(this.selected - Math.floor(roster / 2), this.rows.length - roster));
		const cols = left ? width - left - 3 : width;
		const available = left ? capacity : capacity - roster;
		if (this.displayed !== row) {
			this.displayed = row;
			const duration = Math.floor(row.workMs / 1000);
			this.pages.update(row.name + "  ·  " + row.capability + "  ·  " + label(row) + "  ·  " + duration + "s\n" +
				plain(row.model) + "  ·  " + (row.thinkingLevel ?? "off") + "\n" +
				(row.tokens === undefined ? "用量未报" : row.tokens + " tokens  ·  缓存 " + (row.cacheRead ?? "未知") + "  ·  " +
					(row.cost === undefined ? "费用未知" : "≈ $" + row.cost.toFixed(5))) +
				"\n职责  " + plain(row.charter) + "\n" +
				(row.skippedFor ? reviewSummary(this.team!, row, this.displayedReview) :
					"证据 · 版本 " + row.epoch + "  " + summary(row, this.recent.get(row.name))));
		}
		this.pages.layout(cols, available);
		for (let i = 0; i < roster; i++) {
			const member = this.rows[first + i];
			const detail = this.pages.offset + i;
			const hasDetail = left && detail < this.pages.end;
			if (!member && !hasDetail) break;
			const w = left || width;
			let line = member ? fit((member === row ? "› " : "  ") + member.name + "  " + label(member), w) : "";
			if (member === row) line = focusRow(theme, line, w);
			else if (left) line += " ".repeat(w - visibleWidth(line));
			if (left) line += theme.fg("dim", " │ ") + (hasDetail ? this.pages.lines[detail] : "");
			lines.push(line);
		}
		if (!left) for (let i = this.pages.offset; i < this.pages.end; i++) lines.push(this.pages.lines[i]);
	}
}
