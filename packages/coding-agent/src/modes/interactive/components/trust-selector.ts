import type { TUI } from "@super-pi/tui";
import {
	getProjectTrustOptions,
	type ProjectTrustConflictError,
	type ProjectTrustOption,
	type ProjectTrustStoreEntry,
} from "../../../core/trust-manager.ts";
import { ExtensionSelectorComponent } from "./extension-selector.ts";

export type TrustSelection = Pick<ProjectTrustOption, "trusted" | "updates">;

export interface TrustSelectorOptions {
	cwd: string;
	tui?: TUI;
	savedDecision: ProjectTrustStoreEntry | null;
	conflict?: ProjectTrustConflictError;
	projectTrusted: boolean;
	onSelect: (selection: TrustSelection) => void;
	onCancel: () => void;
}

function formatDecision(trustPath: string | undefined, decision: ProjectTrustStoreEntry | null): string {
	if (decision === null) {
		return "none";
	}
	const label = decision.decision ? "trusted" : "untrusted";
	if (trustPath !== undefined && decision.path !== trustPath) {
		return `${label} (inherited from ${decision.path})`;
	}
	return `${label} (${decision.path})`;
}

export class TrustSelectorComponent extends ExtensionSelectorComponent {
	constructor(options: TrustSelectorOptions) {
		const choices = getProjectTrustOptions(options.cwd);
		const saved = options.savedDecision;
		const labels: string[] = [];
		let initialIndex = choices.length;
		for (let i = 0; i < choices.length; i++) {
			const item = choices[i]!;
			const current = item.savedPath !== undefined && saved?.decision === item.trusted && saved.path === item.savedPath;
			if (current && !options.conflict) initialIndex = i;
			labels.push((current ? "✓ " : "") + item.label);
		}
		labels.push("不更改");
		const decision = options.conflict?.message ?? "已保存 · " + formatDecision(choices[0]?.savedPath, saved);
		const details = options.cwd + "\n" + decision + "\n当前会话 · " + (options.projectTrusted ? "已信任" : "未信任");
		super("项目信任", labels, label => {
			const selected = choices[labels.indexOf(label)];
			if (selected) options.onSelect({ trusted: selected.trusted, updates: selected.updates });
			else options.onCancel();
		}, options.onCancel, { tui: options.tui, details, initialIndex });
	}
}
