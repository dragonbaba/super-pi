import { parentPort } from "node:worker_threads";
import hljs from "highlight.js/lib/core.js";
import { loadAllHighlightLanguages } from "../../../utils/syntax-highlight.ts";
import { MAX_PAINT_BLOCKS, MAX_PAINT_HTML_UNITS, MAX_PAINT_SOURCE_UNITS, type CodePaintRequest } from "./code-paint-protocol.ts";

// The UI admits a single active completion. Match its eager/full registry,
// including aliases and embedded grammars, before parsing that completion.
async function paint({ sources, languages, fullRegistry }: CodePaintRequest): Promise<void> {
	if (sources.length !== languages.length || sources.length > MAX_PAINT_BLOCKS) return parentPort!.postMessage(null);
	if (fullRegistry) {
		try { await loadAllHighlightLanguages(); }
		catch { /* Continue with already registered languages. */ }
	}
	let remaining = MAX_PAINT_SOURCE_UNITS;
	let units = 0;
	const html: (string | undefined)[] = [];
	for (let i = 0; i < sources.length; i++) {
		const code = sources[i];
		const language = languages[i];
		remaining -= code.length + language.length;
		if (remaining < 0) return parentPort!.postMessage(null);
		let value: string | undefined;
		try {
			if (hljs.getLanguage(language)) value = hljs.highlight(code, { language, ignoreIllegals: true }).value;
		} catch {
			// Leave only this block plain. Preserve indices for the rest of the message.
		}
		units += value?.length ?? 0;
		if (units > MAX_PAINT_HTML_UNITS) {
			parentPort!.postMessage(null);
			return;
		}
		html.push(value);
	}
	parentPort!.postMessage(html);
}
parentPort!.on("message", paint);
