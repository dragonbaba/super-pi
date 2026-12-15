import { CONFIG_DIR_NAME } from "../config.ts";
import { emitProjectTrustEvent, type ExtensionRunnerOptions } from "./extensions/runner.ts";
import type { LoadExtensionsResult, ProjectTrustContext } from "./extensions/types.ts";
import type { DefaultProjectTrust } from "./settings-manager.ts";
import {
	getProjectTrustOptions,
	hasTrustRequiringProjectResources,
	ProjectTrustConflictError,
	type ProjectTrustOption,
	type ProjectTrustStore,
} from "./trust-manager.ts";

export type AppMode = "interactive" | "print" | "json" | "rpc";

export interface ResolveProjectTrustedOptions {
	cwd: string;
	trustStore: ProjectTrustStore;
	trustOverride?: boolean;
	defaultProjectTrust?: DefaultProjectTrust;
	extensionsResult?: LoadExtensionsResult;
	projectTrustContext: ProjectTrustContext;
	onExtensionError?: (message: string) => void;
	/** Applies the same fail-closed safety timeout policy to project_trust bootstrap hooks. */
	extensionRunnerOptions?: ExtensionRunnerOptions;
}

function formatProjectTrustPrompt(cwd: string): string {
	return `Trust project folder?\n${cwd}\n\nThis allows Super Pi to load ${CONFIG_DIR_NAME} settings and resources, install missing project packages, and execute project extensions.`;
}

async function selectProjectTrustOption(
	cwd: string,
	ctx: ProjectTrustContext,
	conflict?: ProjectTrustConflictError,
): Promise<ProjectTrustOption | undefined> {
	const options = getProjectTrustOptions(cwd, { includeSessionOnly: true });
	const selected = await ctx.ui.select(
		conflict ? `${conflict.message}\n\n${formatProjectTrustPrompt(cwd)}` : formatProjectTrustPrompt(cwd),
		options.map((option) => option.label),
		{ kind: "permission", initialIndex: options.findIndex(option => !option.trusted && !option.updates.length) },
	);
	return options.find((option) => option.label === selected);
}

function saveProjectTrustPromptResult(trustStore: ProjectTrustStore, result: ProjectTrustOption): void {
	if (result.updates.length > 0) {
		trustStore.setMany(result.updates);
	}
}

export async function resolveProjectTrusted(options: ResolveProjectTrustedOptions): Promise<boolean> {
	if (options.trustOverride !== undefined) {
		return options.trustOverride;
	}
	const requiresTrust = hasTrustRequiringProjectResources(options.cwd);

	if (requiresTrust && options.extensionsResult) {
		const { result, errors } = await emitProjectTrustEvent(
			options.extensionsResult,
			{ type: "project_trust", cwd: options.cwd },
			options.projectTrustContext,
			options.extensionRunnerOptions,
		);
		for (const error of errors) {
			options.onExtensionError?.(`Extension "${error.extensionPath}" project_trust error: ${error.error}`);
		}
		if (result) {
			const trusted = result.trusted === "yes";
			if (result.remember === true) {
				options.trustStore.set(options.cwd, trusted);
			}
			return trusted;
		}
	}

	let conflict: ProjectTrustConflictError | undefined;
	try {
		const decision = options.trustStore.get(options.cwd);
		if (decision !== null) return decision;
	} catch (error) {
		if (!(error instanceof ProjectTrustConflictError)) throw error;
		conflict = error;
	}

	if (!conflict) {
		if (!requiresTrust) return true;
		switch (options.defaultProjectTrust ?? "ask") {
			case "always":
				return true;
			case "never":
				return false;
			case "ask":
				break;
		}
	}

	if (!options.projectTrustContext.hasUI) {
		return false;
	}

	const selected = await selectProjectTrustOption(options.cwd, options.projectTrustContext, conflict);
	if (selected !== undefined) {
		saveProjectTrustPromptResult(options.trustStore, selected);
		return selected.trusted;
	}
	return false;
}
