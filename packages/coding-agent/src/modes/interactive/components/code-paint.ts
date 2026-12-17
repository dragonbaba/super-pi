import { Worker } from "node:worker_threads";
import { supportsLanguage } from "../../../utils/syntax-highlight.ts";
import type { MarkdownTheme } from "@super-pi/tui";
import type { AssistantMessageComponent } from "./assistant-message.ts";
import { paintSyntaxHtml } from "../theme/theme.ts";
import { MAX_PAINT_BLOCKS, MAX_PAINT_SOURCE_UNITS, type CodePaintRequest } from "./code-paint-protocol.ts";

type PaintResult = (string | undefined)[];

interface PaintJob extends CodePaintRequest {
	owner: WeakRef<MessageCodePaint>;
	generation: number;
}

/** The interactive session owns one lazy parser and admits only the latest waiting completion. */
export class CodePaintQueue {
	private worker?: Worker;
	private retired = false;
	private active?: PaintJob;
	private pending?: PaintJob;

	submit(job: PaintJob): void {
		if (this.retired) return;
		if (!this.active) {
			this.start(job);
			return;
		}
		this.pending?.owner.deref()?.defer(this.pending.generation);
		this.pending = job;
	}

	cancel(owner: MessageCodePaint): void {
		if (this.pending?.owner.deref() === owner) this.pending = undefined;
		if (this.active?.owner.deref() === owner) {
			// postMessage already cloned the request. Keep the active slot until
			// its response arrives but release the local source references now.
			this.active.sources.length = 0;
			this.active.languages.length = 0;
		}
	}

	private start(job: PaintJob): void {
		if (!job.owner.deref()?.isCurrent(job.generation)) return;
		try {
			if (!this.worker) {
				const name = import.meta.url.endsWith(".ts") ? "./code-paint-worker.ts" : "./code-paint-worker.js";
				const worker = new Worker(new URL(name, import.meta.url), { execArgv: [] });
				this.worker = worker;
				worker.on("message", this.receive);
				worker.once("error", () => this.failed(worker));
				worker.once("exit", () => this.failed(worker));
				worker.unref();
			}
			this.active = job;
			this.worker.postMessage({ sources: job.sources, languages: job.languages, fullRegistry: job.fullRegistry } satisfies CodePaintRequest);
		} catch {
			this.active = undefined;
		}
	}

	private readonly receive = (html: PaintResult | null): void => {
		const job = this.active;
		this.active = undefined;
		const next = this.pending;
		this.pending = undefined;
		if (next) this.start(next);
		if (job && html) job.owner.deref()?.apply(job, html);
	};

	private failed(worker: Worker): void {
		if (this.worker !== worker) return;
		this.worker = undefined;
		this.active = undefined;
		const next = this.pending;
		this.pending = undefined;
		if (next) this.start(next);
	}

	retire(): void {
		this.retired = true;
		this.active = undefined;
		this.pending = undefined;
	}

	async close(): Promise<void> {
		this.retire();
		const worker = this.worker;
		this.worker = undefined;
		if (worker) {
			worker.off("message", this.receive);
			await worker.terminate();
		}
	}
}

/** Only the final render collects normalized Markdown tokens. A pending frame just emits its original rows. */
export class MessageCodePaint {
	private generation = 0;
	private collecting = false;
	private sources?: string[];
	private languages?: string[];
	private units = 0;
	private fullRegistry?: boolean;
	private colors?: PaintResult;
	private theme: MarkdownTheme;
	private readonly queue: CodePaintQueue;
	private readonly owner: AssistantMessageComponent;
	private readonly repaint: (owner: AssistantMessageComponent) => void;

	constructor(queue: CodePaintQueue, theme: MarkdownTheme, owner: AssistantMessageComponent, repaint: (owner: AssistantMessageComponent) => void) {
		this.owner = owner;
		this.queue = queue;
		this.theme = theme;
		this.repaint = repaint;
	}

	reset(collect: boolean, theme: MarkdownTheme): void {
		this.queue.cancel(this);
		this.generation++;
		this.fullRegistry = undefined;
		this.collecting = collect;
		this.sources = undefined;
		this.languages = undefined;
		this.units = 0;
		this.colors = undefined;
		this.theme = theme;
	}

	readonly highlight = (code: string, lang?: string): readonly string[] | undefined => {
		if (!lang || !supportsLanguage(lang)) {
			return this.theme.highlightCode?.(code, lang);
		}
		// The same snippet can be shown under two different grammars. Keep
		// the bounded parallel arrays and avoid forming keys from source text.
		if (this.sources && this.languages) {
			for (let i = 0; i < this.sources.length; i++) {
				if (this.languages[i] === lang && this.sources[i] === code) {
					const html = this.colors?.[i];
					return html === undefined ? undefined : paintSyntaxHtml(html);
				}
			}
		}
		if (this.collecting && code.length + lang.length <= MAX_PAINT_SOURCE_UNITS - this.units) {
			const sources = this.sources ??= [];
			if (sources.length < MAX_PAINT_BLOCKS) {
				(this.languages ??= []).push(lang);
				sources.push(code);
				this.units += code.length + lang.length;
			}
		}
		return undefined;
	};

	finishRender(): void {
		if (!this.collecting) return;
		this.collecting = false;
		const sources = this.sources;
		const languages = this.languages;
		this.sources = undefined;
		this.languages = undefined;
		this.fullRegistry = supportsLanguage("xml");
		if (sources?.length && languages) {
			this.queue.submit({ owner: new WeakRef(this), generation: this.generation, sources, languages, fullRegistry: this.fullRegistry });
		}
	}

	refreshGrammar(): void {
		if (this.fullRegistry === false && supportsLanguage("xml")) this.reset(true, this.theme);
	}

	defer(generation: number): void {
		// An overtaken waiting message can collect its blocks again on a later layout.
		if (this.isCurrent(generation)) {
			this.units = 0;
			this.collecting = true;
		}
	}

	isCurrent(generation: number): boolean { return generation === this.generation; }

	apply(job: PaintJob, html: PaintResult): void {
		if (!this.isCurrent(job.generation) || job.sources.length !== html.length) return;
		this.sources = job.sources;
		this.languages = job.languages;
		this.colors = html;
		this.repaint(this.owner);
	}
}
