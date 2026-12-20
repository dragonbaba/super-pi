import { randomUUID } from "node:crypto";
import { PlanExecutionOwner } from "./execution-owner.ts";
import {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	borrowResultInputs,
	findNonReadOnlyShellSegment,
} from "@super-pi/coding-agent";
import { completePlanArguments } from "./command.ts";
import {
	normalizePlanModeCompletion,
	PLAN_MODE_COMPLETE_PARAMS,
	PLAN_MODE_COMPLETE_TOOL_NAME,
	planModeCompleted,
	renderPlanModeCompletion,
} from "./completion-tool.ts";
import {
	isStaleExtensionContextError,
	onAgentSettled,
	setPlanThinkingLevel,
} from "./extension-runtime.ts";
import {
	formatImplementationHandoff,
	startFreshImplementationFromState,
} from "./fresh-implementation.ts";
import {
	createImplementationRetentionCoordinator,
	implementationRetentionPreview,
} from "./implementation-retention.ts";
import { invalidPlanMessage, latestAssistantText, parseProposedPlan } from "./message-transform.ts";
import { createPlanActionController } from "./plan-action-controller.ts";
import { createPlanExportController } from "./plan-export-controller.ts";
import {
	clearPlanModeUi,
	planModeStatusText as formatPlanModeStatusText,
	showStoredPlan,
	updatePlanModeUi,
} from "./presentation.ts";
import { buildPlanModePrompt } from "./prompt.ts";
import {
	answerPlanModeQuestions,
	normalizePlanModeQuestionParams,
	PLAN_MODE_QUESTION_PARAMS,
	PLAN_MODE_QUESTION_TOOL_NAME,
	planModeQuestionCancelled,
} from "./question-tool.ts";
import { withoutRequiredPlanModeTools, withRequiredPlanModeTools } from "./required-tools.ts";
import {
	preflightSavedPlanImplementation,
	savedPlanBlocksNewWorkflow,
} from "./saved-plan-preflight.ts";
import {
	awaitPlanModeSettingsWrites,
	configuredImplementationPlanRetention,
	configuredThinkingLevel,
	type PlanModeSettings,
	readPlanModeSettings,
} from "./settings.ts";
import { type PlanCompletionSource, type PlanModeState, restorePlanModeState } from "./state.ts";
import {
	canSelectToolInPlanMode,
	classifyPlanModeTool,
	readCommand,
} from "./tool-policy.ts";
import {
	compareTools,
	filterAvailableSelectedToolNames,
	snapshotPlanModeSelectedNames,
	snapshotPlanModeToolNames,
	toolPolicyLabel,
} from "./tool-selection.ts";

const STATE_ENTRY_TYPE = "plan-mode-state";
const PROPOSED_PLAN_MESSAGE_TYPE = "proposed-plan";
const BLOCKED_BUILTIN_TOOLS = new Set(["edit", "write", "delete", "move", "file_batch"]);
const DEFAULT_TOOLS = ["read", "bash", "edit", "write"];
const PLAN_MODE_INSTRUCTION_MESSAGE_TYPE = "plan-mode-instructions-v1";
type PlanModeInstructionState = "active" | "inactive";

type SessionBranch = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;

function latestPlanRecordId(branch: SessionBranch): string | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE) return entry.id;
	}
	return undefined;
}

function restorePlanModeInstructionState(branch: SessionBranch): PlanModeInstructionState | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "custom_message") continue;
		if (entry.customType !== PLAN_MODE_INSTRUCTION_MESSAGE_TYPE) continue;
		const details = entry.details as { version?: unknown; state?: unknown } | undefined;
		if (details?.version !== 1) continue;
		if (details.state === "active" || details.state === "inactive") return details.state;
	}
	return undefined;
}

function planModeInstructionMessage(state: PlanModeInstructionState) {
	return {
		customType: PLAN_MODE_INSTRUCTION_MESSAGE_TYPE,
		content:
			state === "active"
				? `The following Plan Mode instructions are now active and supersede any earlier Plan Mode state:\n\n${buildPlanModePrompt()}`
				: "Plan Mode is now inactive. Earlier Plan Mode instructions no longer apply; follow the ordinary session instructions and currently available tools.",
		display: false,
		details: { version: 1, state },
	};
}
interface ReadyPresentationIntent {
	nonce: number;
	plan: string;
	source: PlanCompletionSource;
}
type InteractiveUi = typeof import("./interactive-ui.ts");

interface PlanModeDependencies {
	readSettings?(): ReturnType<typeof readPlanModeSettings>;
	settingsPath?: string;
	loadInteractiveUi?(): Promise<InteractiveUi>;
}
export default function planMode(pi: ExtensionAPI, dependencies: PlanModeDependencies = {}) {
	let interactiveUiPromise: Promise<InteractiveUi> | undefined;
	const loadInteractiveUi = () => {
		if (dependencies.loadInteractiveUi) return dependencies.loadInteractiveUi();
		if (!interactiveUiPromise) {
			interactiveUiPromise = import("./interactive-ui.ts").catch((error) => {
				interactiveUiPromise = undefined;
				throw error;
			});
		}
		return interactiveUiPromise;
	};
	let state: PlanModeState = { enabled: false, awaitingAction: false };
	let settings: PlanModeSettings = { thinkingLevel: "inherit" };
	let previousTools: string[] | undefined;
	let readyPresentationIntent: ReadyPresentationIntent | undefined;
	let latestCommandContext: ExtensionCommandContext | undefined;
	let nextReadyPresentationNonce = 0;
	let menuGeneration = 0;
	let workflowGeneration = 0;
	let instructionState: PlanModeInstructionState | undefined;
	let menuController = new AbortController();
	let readyTask: Promise<void> | undefined;
	function toolSelectionMode(): "plan" | undefined { return state.enabled ? "plan" : undefined; }
	function readOnlyShellSubcommands() { return state.enabled ? settings.safeSubcommands : undefined; }
	const executionOwner = new PlanExecutionOwner(pi, () => {
		abortMenu("Plan menu replaced");
	}, () => { menuController = new AbortController(); }, () => awaitPlanModeSettingsWrites(dependencies.settingsPath), toolSelectionMode, readOnlyShellSubcommands);
	const implementationRetention = createImplementationRetentionCoordinator();
	let owner: ExtensionContext["sessionManager"] | undefined;
	let savedState: PlanModeState | undefined;
	let savedRecordId: string | undefined;
	let savedLeafId: string | null | undefined;
	let shutdownTask: Promise<void> | undefined;
	const persistState = () => {
		pi.appendEntry<PlanModeState>(STATE_ENTRY_TYPE, state);
		savedState = state;
		savedLeafId = owner?.getLeafId?.();
		savedRecordId = savedLeafId ?? undefined;
	};
	const planExports = createPlanExportController({
		getState: () => state,
		getSettings: () => settings,
		finishReady: (ctx) => exitPlanMode(ctx),
		trackWrite: (run) => executionOwner.track(run),
	});
	const planActions = createPlanActionController({
		loadInteractiveUi,
		getState: () => state,
		captureLifecycle: captureMenuLifecycle,
		statusText: planStatusText,
		implementationOutcome,
		getExportDestination: (ctx) => planExports.getDestination(ctx),
		show: (ctx) => showStoredPlan(pi, ctx, state),
		finalize: requestFinalPlan,
		implementHere: startImplementation,
		implementFresh: startFreshImplementation,
		exportPlan: (ctx, path, signal, isCurrent) => planExports.export(path, ctx, signal, isCurrent),
		settings: showSettings,
		save: savePlanForLater,
		stay: updateUi,
		exitReady: async (ctx) => {
			await exitPlanMode(ctx);
			ctx.ui.notify("Plan mode disabled. Proposed plan discarded.", "info");
		},
		clearSaved: async (ctx) => {
			await exitPlanMode(ctx);
			ctx.ui.notify("Saved plan cleared.", "info");
		},
	});

	pi.registerFlag("plan", {
		description: "Start in Codex-like Plan mode",
		type: "boolean",
		default: false,
	});

	pi.registerTool({
		name: PLAN_MODE_QUESTION_TOOL_NAME,
		label: "Plan question",
		description:
			"Ask the user one to three Plan-mode clarification questions with meaningful options, then wait for the answer. Only available while Plan mode is active.",
		promptSnippet: "Ask user decision questions while Plan mode is active",
		promptGuidelines: [
			"In Plan mode, use plan_mode_question for important preferences, tradeoffs, or assumptions that cannot be discovered from read-only exploration.",
		],
		parameters: PLAN_MODE_QUESTION_PARAMS,
		async execute(_toolCallId, params: unknown, _signal, _onUpdate, ctx) {
			if (!state.enabled) {
				return planModeQuestionCancelled(
					[],
					"plan_mode_inactive",
					"Error: plan_mode_question is only available while Plan mode is active.",
				);
			}

			const parsed = normalizePlanModeQuestionParams(params);
			if (!parsed.ok) {
				return planModeQuestionCancelled([], "invalid_input", `Error: ${parsed.error}`);
			}

			if (!ctx.hasUI) {
				return planModeQuestionCancelled(
					parsed.questions,
					"ui_unavailable",
					"Unable to ask Plan-mode questions because interactive UI is not available.",
				);
			}

			const sessionGeneration = menuGeneration;
			const questionWorkflowGeneration = workflowGeneration;
			return answerPlanModeQuestions(parsed.questions, executionOwner.context(ctx), {
				isCurrent: () =>
					sessionGeneration === menuGeneration && questionWorkflowGeneration === workflowGeneration,
				isEnabled: () => state.enabled,
			});
		},
	});

	pi.registerTool({
		name: PLAN_MODE_COMPLETE_TOOL_NAME,
		label: "Complete plan",
		description:
			"Submit the complete decision-ready implementation plan for user review. Only available while Plan mode is active, and must be the final standalone action.",
		promptSnippet: "Submit the final Plan-mode implementation plan",
		promptGuidelines: [
			"Call plan_mode_complete alone as the final action only after the implementation plan is decision-complete.",
		],
		parameters: PLAN_MODE_COMPLETE_PARAMS,
		renderResult: borrowResultInputs(renderPlanModeCompletion),
		async execute(_toolCallId, params: unknown, _signal, _onUpdate, ctx) {
			if (!state.enabled) {
				throw new Error("plan_mode_complete is only available while Plan mode is active");
			}
			const parsed = normalizePlanModeCompletion(params);
			if (!parsed.ok) throw new Error(parsed.error);

			acceptCompletedPlan(parsed.plan, PLAN_MODE_COMPLETE_TOOL_NAME, ctx);
			return planModeCompleted(parsed.plan);
		},
	});

	// Plan-only schemas should not be active before lifecycle restoration.
	deactivatePlanModeQuestionTool();

	pi.registerCommand("plan", {
		description: "Enter or manage Codex-like Plan mode",
		getArgumentCompletions: completePlanArguments,
		handler: async (args, ctx) => {
			ctx = executionOwner.context(ctx);
			latestCommandContext = ctx;
			const prompt = args.trim();
			const command = prompt.toLowerCase();
			if (command === "start") {
				if (savedPlanBlocksNewWorkflow(ctx, state.savedPlan !== undefined && !state.enabled))
					return;
				if (state.enabled) {
					ctx.ui.notify("Plan mode is already active.", "info");
					return;
				}
				await enterPlanMode(ctx);
				ctx.ui.notify("Plan mode enabled. I will explore and plan, but not modify files.", "info");
				return;
			}
			if (command === "show") {
				showStoredPlan(pi, ctx, state);
				return;
			}
			if (command === "finalize") {
				requestFinalPlan(ctx);
				return;
			}
			if (command === "implement") {
				if (!(state.enabled && state.latestPlan?.trim()) && !state.savedPlan?.plan.trim()) {
					ctx.ui.notify("No completed plan is available to implement.", "warning");
					return;
				}
				await startImplementation(ctx);
				return;
			}
			if (command === "save") {
				await savePlanForLater(ctx);
				return;
			}
			const exportMatch = /^export(?:\s+([\s\S]+))?$/iu.exec(prompt);
			if (exportMatch) {
				const lifecycle = captureMenuLifecycle();
				await planExports.export(exportMatch[1], ctx, lifecycle.signal, lifecycle.isCurrent);
				return;
			}
			if (command === "exit" || command === "off") {
				const notification = state.activeImplementation
					? "Active implementation plan cleared."
					: state.savedPlan
						? "Saved plan cleared."
						: state.latestPlan
							? "Plan mode disabled. Proposed plan discarded."
							: "Plan mode disabled.";
				await exitPlanMode(ctx);
				ctx.ui.notify(notification, "info");
				return;
			}
			if (command === "tools") {
				if (savedPlanBlocksNewWorkflow(ctx, state.savedPlan !== undefined && !state.enabled))
					return;
				if (state.enabled) {
					const message =
						"Plan-mode tools are locked while Planning is active. Exit Plan mode and choose tools before starting again.";
					if (!ctx.hasUI) throw new Error(message);
					ctx.ui.notify(message, "warning");
					return;
				}
				if (!ctx.hasUI) {
					throw new Error("/plan tools requires TUI or RPC mode and is unavailable here.");
				}
				await showLaunchMenu(ctx, "tools");
				return;
			}
			if (prompt) {
				if (savedPlanBlocksNewWorkflow(ctx, state.savedPlan !== undefined && !state.enabled))
					return;
				await enterPlanModeWithPrompt(prompt, ctx);
				return;
			}
			if (!ctx.hasUI) {
				throw new Error(
					"The interactive /plan menu is unavailable in print and JSON modes. Use /plan start or /plan <prompt>.",
				);
			}
			if (!state.enabled) {
				if (state.activeImplementation && ctx.hasUI) {
					await showActivePlanMenu(ctx);
					return;
				}
				if (state.savedPlan) {
					await planActions.showSaved(ctx);
					return;
				}
				await showLaunchMenu(ctx);
				return;
			}
			await planActions.showCurrent(ctx);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const generation = ++menuGeneration;
		abortMenu("Plan-mode session replaced");
		menuController = new AbortController();
		readyPresentationIntent = undefined;
		latestCommandContext = undefined;
		implementationRetention.reset();
		settings = { thinkingLevel: "inherit" };
		owner = ctx.sessionManager;
		shutdownTask = undefined;
		savedState = undefined;
		const branch = ctx.sessionManager.getBranch();
		const restoredState = restorePlanModeState(branch, STATE_ENTRY_TYPE);
		const restoredInstruction = restorePlanModeInstructionState(branch);
		const restoredRecordId = latestPlanRecordId(branch);
		const restoredLeafId = branch.at(-1)?.id ?? null;
		const applyStartupFlag = pi.getFlag("plan") === true && !(_event.reason === "new" && restoredState.activeImplementation);
		const loadedSettings = await (dependencies.readSettings?.() ?? readPlanModeSettings());
		if (generation !== menuGeneration || menuController.signal.aborted) return;
		if (loadedSettings.kind === "loaded") settings = loadedSettings.settings;
		else if (loadedSettings.kind === "invalid") {
			ctx.ui.notify(`pi-plan-mode settings ignored: ${loadedSettings.reason}`, "warning");
		}
		if (loadedSettings.notice) ctx.ui.notify(loadedSettings.notice, "warning");
		const publish = (): undefined => {
			state = restoredState;
			savedState = restoredState;
			savedRecordId = restoredRecordId;
			savedLeafId = restoredLeafId;
			instructionState = restoredInstruction;
			implementationRetention.restore(state.activeImplementation);
			const persistFlagActivation = applyStartupFlag && !state.enabled;
			if (persistFlagActivation) {
				state = state.savedPlan
					? {
							...state,
							enabled: true,
							latestPlan: state.savedPlan.plan,
							latestPlanSource: state.savedPlan.source,
							awaitingAction: true,
							savedPlan: undefined,
							activeImplementation: undefined,
						}
					: { ...state, enabled: true, activeImplementation: undefined };
			}
			if (state.enabled) {
				activatePlanModeTools();
				applyPlanThinkingLevel();
			} else deactivatePlanModeQuestionTool();
			if (persistFlagActivation) persistState();
			updateUi(ctx);
		};
		if (restoredState.enabled || applyStartupFlag) await changeMode(publish);
		else publish();
	});

	pi.on("thinking_level_select", (event) => {
		if (!state.enabled || !state.appliedThinkingLevel) return;
		if (event.level !== state.appliedThinkingLevel) {
			state = {
				...state,
				manualThinkingLevel: event.level,
				previousThinkingLevel: undefined,
				appliedThinkingLevel: undefined,
			};
			persistState();
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.sessionManager !== owner) return;
		return shutdownTask ??= finishShutdown(ctx);
	});

	async function finishShutdown(ctx: ExtensionContext) {
		const generation = ++menuGeneration;
		abortMenu("Plan-mode session shut down");
		readyPresentationIntent = undefined;
		latestCommandContext = undefined;
		instructionState = undefined;
		implementationRetention.reset();
		await awaitPlanModeSettingsWrites(dependencies.settingsPath);
		if (generation !== menuGeneration) return;
		try {
			if (savedState) {
				captureManualThinkingLevel();
				const changed = state !== savedState;
				const checkCompletion = state.enabled && !state.latestPlan && ctx.sessionManager.getLeafId?.() !== savedLeafId;
				if (changed || checkCompletion) {
					const branch = ctx.sessionManager.getBranch();
					if (latestPlanRecordId(branch) === savedRecordId &&
						(changed || restorePlanModeState(branch, STATE_ENTRY_TYPE).latestPlan)) persistState();
				}
			}
		} finally {
			if (savedState && state.enabled) {
				restoreTools();
				restoreThinkingLevel();
			}
			clearUi(ctx);
			owner = undefined;
			savedState = undefined;
		}
	}

	pi.on("tool_call", async (event) => {
		if (!state.enabled) return;
		if (event.toolName === "update_plan") {
			return {
				block: true,
				reason:
					"Plan mode blocks update_plan because it tracks execution progress rather than conversational planning.",
			};
		}
		const calledTool = toolByName(event.toolName);
		if (calledTool && classifyPlanModeTool(calledTool) === "blocked") {
			return {
				block: true,
				reason: `Plan mode blocks built-in tool '${event.toolName}' because its policy class is blocked.`,
			};
		}
		if (!calledTool && BLOCKED_BUILTIN_TOOLS.has(event.toolName)) {
			return {
				block: true,
				reason: `Plan mode blocks built-in tool '${event.toolName}' because its metadata is unavailable.`,
			};
		}
		// Built-in-compatible overrides retain the canonical name but replace its source metadata.
		if (event.toolName !== "bash" && event.toolName !== "powershell") return;

		const command = readCommand(event.input);
		const blocked = findNonReadOnlyShellSegment(event.toolName, command, settings.safeSubcommands);
		if (blocked !== undefined) {
			return {
				block: true,
				reason: `Plan mode blocks ${event.toolName} commands outside its reviewed inspection policy or containing explicitly unsafe arguments.\nBlocked command: ${blocked}`,
			};
		}
	});

	pi.on("context", async (event, ctx) => {
		const result = implementationRetention.transformContext(event.messages, state);
		if (result.clearActiveImplementationId) {
			clearActiveImplementation(result.clearActiveImplementationId, ctx);
		}
		return { messages: result.messages as typeof event.messages };
	});

	pi.on("before_agent_start", (event, ctx) => {
		const nextInstructionState: PlanModeInstructionState = state.enabled ? "active" : "inactive";
		const instructionChanged = instructionState !== nextInstructionState;
		if (!state.enabled) {
			if (!instructionChanged || instructionState === undefined) return;
			instructionState = nextInstructionState;
			return { message: planModeInstructionMessage(nextInstructionState) };
		}
		if (state.latestPlan || state.awaitingAction) {
			abortMenu("Plan revision started");
			menuController = new AbortController();
			workflowGeneration += 1;
			readyPresentationIntent = undefined;
			state = {
				...state,
				latestPlan: undefined,
				latestPlanSource: undefined,
				awaitingAction: false,
			};
			persistState();
			updateUi(ctx);
		}
		applyPlanModeTools();
		if (!instructionChanged) return;
		instructionState = nextInstructionState;
		return { message: planModeInstructionMessage(nextInstructionState) };
	});

	pi.on("agent_end", async (event, ctx) => {
		if (!state.enabled) return;

		const text = latestAssistantText(event.messages);
		const parsedPlan = parseProposedPlan(text);
		if (parsedPlan.kind !== "valid") {
			if (parsedPlan.kind !== "absent") {
				ctx.ui.notify(invalidPlanMessage(parsedPlan.kind), "warning");
			}
			persistState();
			updateUi(ctx);
			return;
		}
		acceptCompletedPlan(parsedPlan.plan, "legacy_proposed_plan", ctx);
	});

	onAgentSettled(pi, async (_event, ctx) => {
		const settledImplementationId = implementationRetention.implementationSettled(
			state.activeImplementation,
		);
		if (settledImplementationId) clearActiveImplementation(settledImplementationId, ctx);

		const intent = readyPresentationIntent;
		if (!intent || !readyPresentationIsCurrent(intent)) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return;

		readyPresentationIntent = undefined;
		try {
			if (intent.source === "legacy_proposed_plan") {
				pi.sendMessage(
					{
						customType: PROPOSED_PLAN_MESSAGE_TYPE,
						content: `**Proposed Plan**\n\n${intent.plan}`,
						display: true,
					},
					{ triggerTurn: false },
				);
			}
			if (ctx.hasUI && completedPlanIsCurrent(intent)) {
				if (!readyTask) {
					readyTask = presentReady(intent, latestCommandContext ?? executionOwner.context(ctx));
				} else readyPresentationIntent = intent;
			}
		} catch (error: unknown) {
			if (!isStaleExtensionContextError(error)) throw error;
		}
	});

	async function presentReady(intent: ReadyPresentationIntent, ctx: ExtensionContext): Promise<void> {
		try {
			if (!pi.waitForExecutionIdle) throw new Error("This host cannot confirm execution completion for Plan mode.");
			await pi.waitForExecutionIdle();
			if (completedPlanIsCurrent(intent)) await planActions.showReady(ctx);
		} catch (error) {
			if (!isStaleExtensionContextError(error)) ctx.ui.notify(`Unable to show Plan actions: ${error instanceof Error ? error.message : String(error)}`, "error");
		} finally {
			readyTask = undefined;
			const next = readyPresentationIntent;
			if (next && readyPresentationIsCurrent(next)) {
				readyPresentationIntent = undefined;
				readyTask = presentReady(next, latestCommandContext ?? ctx);
			}
		}
	}

	async function changeMode(publish: () => undefined): Promise<void> {
		if (pi.getToolCatalog?.().selectionMode === "swarm") throw new Error("Stop Swarm before switching to Plan mode.");
		if (!pi.transitionExecution || !pi.registerExecutionOwner) throw new Error("This host cannot safely switch Plan mode. Native execution transitions are required.");
		const generation = menuGeneration;
		await pi.transitionExecution(() => {
			if (generation !== menuGeneration) throw new Error("Plan session changed before publication.");
			publish();
		});
	}
	function abortMenu(message: string): void {
		const reason = new DOMException(message, "AbortError"); reason.stack = `AbortError: ${message}`;
		menuController.abort(reason);
	}

	async function enterPlanMode(ctx: ExtensionContext, selectedToolNames?: string[]) {
		await changeMode(() => {
			if (selectedToolNames) state = { ...state, selectedToolNames, selectedToolKeys: undefined };
			workflowGeneration += 1;
			if (!state.enabled) previousTools = withoutRequiredPlanModeTools(safeGetActiveTools());
			state = {
				...state,
				enabled: true,
				awaitingAction: false,
				savedPlan: undefined,
				activeImplementation: undefined,
			};
			activatePlanModeTools();
			applyPlanThinkingLevel();
			persistState();
			updateUi(ctx);
		});
	}

	async function enterPlanModeWithPrompt(prompt: string, ctx: ExtensionContext) {
		const previousState = state;
		const wasEnabled = state.enabled;
		await enterPlanMode(ctx);
		if (!wasEnabled) {
			ctx.ui.notify("Plan mode enabled. I will explore and plan, but not modify files.", "info");
		}
		if (sendPlanModeUserMessage(prompt, ctx)) return;
		await changeMode(() => {
			if (!previousState.enabled) {
				restoreTools();
				restoreThinkingLevel();
			}
			state = previousState;
			persistState();
			updateUi(ctx);
		});
	}

	async function exitPlanMode(ctx: ExtensionContext) {
		await changeMode(() => {
			workflowGeneration += 1;
			const wasEnabled = state.enabled;
			readyPresentationIntent = undefined;
			state = {
				...state,
				enabled: false,
				latestPlan: undefined,
				latestPlanSource: undefined,
				awaitingAction: false,
				savedPlan: undefined,
				activeImplementation: undefined,
				manualThinkingLevel: undefined,
			};
			if (wasEnabled) {
				restoreTools();
				restoreThinkingLevel();
				state = { ...state, manualThinkingLevel: undefined };
			}
			persistState();
			updateUi(ctx);
		});
	}

	function sendPlanModeUserMessage(message: string, ctx: ExtensionContext) {
		try {
			if (ctx.isIdle()) pi.sendUserMessage(message);
			else pi.sendUserMessage(message, { deliverAs: "followUp" });
			return true;
		} catch (error: unknown) {
			const detail = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Unable to send Plan-mode message: ${detail}`, "error");
			return false;
		}
	}

	function acceptCompletedPlan(plan: string, source: PlanCompletionSource, ctx: ExtensionContext) {
		const normalized = normalizePlanModeCompletion({ plan });
		if (!normalized.ok) {
			ctx.ui.notify(`Proposed plan is not ready: ${normalized.error}.`, "warning");
			persistState();
			updateUi(ctx);
			return;
		}
		if (
			state.enabled &&
			state.awaitingAction &&
			state.latestPlan === normalized.plan &&
			state.latestPlanSource === source
		) {
			return;
		}
		state = {
			...state,
			latestPlan: normalized.plan,
			latestPlanSource: source,
			awaitingAction: true,
		};
		readyPresentationIntent = {
			nonce: ++nextReadyPresentationNonce,
			plan: normalized.plan,
			source,
		};
		persistState();
		updateUi(ctx);
	}

	function completedPlanIsCurrent(intent: ReadyPresentationIntent) {
		return (
			state.enabled &&
			state.awaitingAction &&
			state.latestPlan === intent.plan &&
			state.latestPlanSource === intent.source
		);
	}

	function readyPresentationIsCurrent(intent: ReadyPresentationIntent) {
		return completedPlanIsCurrent(intent) && readyPresentationIntent?.nonce === intent.nonce;
	}

	function requestFinalPlan(ctx: ExtensionContext) {
		if (!state.enabled) {
			ctx.ui.notify("Plan mode is not active. Use /plan first.", "warning");
			return;
		}
		sendPlanModeUserMessage(
			"Finalize the current implementation plan now. If any material decision remains, use plan_mode_question instead. Otherwise call plan_mode_complete alone as your final action with the complete decision-ready plan.",
			ctx,
		);
	}

	async function savePlanForLater(ctx: ExtensionContext) {
		const plan = state.enabled ? state.latestPlan?.trim() : undefined;
		if (!plan) {
			const message = "No completed plan is available to save.";
			if (!ctx.hasUI) throw new Error(message);
			ctx.ui.notify(message, "warning");
			return;
		}
		const source = state.latestPlanSource ?? "legacy_proposed_plan";
		await changeMode(() => {
			if (!state.enabled || state.latestPlan?.trim() !== plan) throw new Error("The completed plan changed before it could be saved.");
			workflowGeneration += 1;
			readyPresentationIntent = undefined;
			state = {
				...state,
				enabled: false,
				latestPlan: undefined,
				latestPlanSource: undefined,
				awaitingAction: false,
				savedPlan: { plan, source },
				activeImplementation: undefined,
				manualThinkingLevel: undefined,
			};
			restoreTools();
			restoreThinkingLevel();
			state = { ...state, manualThinkingLevel: undefined };
			persistState();
			updateUi(ctx);
		});
		ctx.ui.notify("Plan saved for later. Plan mode disabled.", "info");
	}

	async function startFreshImplementation(ctx: ExtensionContext, menuIsCurrent: () => boolean) {
		if (!menuIsCurrent()) return;
		const approvedState = state;
		await changeMode(() => { if (state !== approvedState) throw new Error("The approved plan changed before session replacement."); });
		const lifecycle = captureMenuLifecycle();
		await startFreshImplementationFromState(ctx, {
			getState: () => state,
			menuIsCurrent: lifecycle.isCurrent,
			retention: configuredImplementationPlanRetention(settings),
			stateEntryType: STATE_ENTRY_TYPE,
		});
	}

	async function startImplementation(ctx: ExtensionContext) {
		const savedPlan = state.enabled ? undefined : state.savedPlan;
		if (savedPlan) {
			const sessionGeneration = menuGeneration;
			const planWorkflowGeneration = workflowGeneration;
			const isCurrent = () =>
				sessionGeneration === menuGeneration &&
				planWorkflowGeneration === workflowGeneration &&
				!menuController.signal.aborted &&
				!state.enabled &&
				state.savedPlan === savedPlan;
			if (!(await preflightSavedPlanImplementation(ctx, isCurrent))) return;
		}
		const plan = (state.enabled ? state.latestPlan : savedPlan?.plan)?.trim();
		const source =
			(state.enabled ? state.latestPlanSource : savedPlan?.source) ?? "legacy_proposed_plan";
		if (!plan) {
			ctx.ui.notify("Plan mode disabled. No proposed plan is available to implement.", "warning");
			return;
		}

		const previousState = state;
		const wasEnabled = state.enabled;
		await changeMode(() => {
			if ((state.enabled ? state.latestPlan : state.savedPlan?.plan)?.trim() !== plan) throw new Error("The completed plan changed before implementation.");
			workflowGeneration += 1;
			readyPresentationIntent = undefined;
			state = {
				...state,
				enabled: false,
				latestPlan: undefined,
				latestPlanSource: undefined,
				awaitingAction: false,
				savedPlan: undefined,
				activeImplementation: {
					id: randomUUID(),
					plan,
					source,
					startedAt: Date.now(),
					retention: configuredImplementationPlanRetention(settings),
				},
				manualThinkingLevel: undefined,
			};
			if (wasEnabled) {
				restoreTools();
				restoreThinkingLevel();
				state = { ...state, manualThinkingLevel: undefined };
			}
			persistState();
			updateUi(ctx);
		});

		const sent = sendPlanModeUserMessage(formatImplementationHandoff(plan), ctx);
		if (!sent) {
			await changeMode(() => {
				if (savedPlan) {
					state = previousState;
				} else {
					state = previousState;
					activatePlanModeTools();
					applyPlanThinkingLevel();
				}
				persistState();
				updateUi(ctx);
			});
		}
	}

	function clearActiveImplementation(id: string, ctx: ExtensionContext) {
		if (state.activeImplementation?.id !== id) return false;
		workflowGeneration += 1;
		state = { ...state, activeImplementation: undefined };
		persistState();
		updateUi(ctx);
		return true;
	}

	async function showLaunchMenu(ctx: ExtensionContext, initialScreen: "main" | "tools" = "main") {
		const lifecycle = captureMenuLifecycle();
		if (!lifecycle.isCurrent() || lifecycle.signal.aborted) return;
		const ui = await loadInteractiveUi();
		if (!lifecycle.isCurrent() || lifecycle.signal.aborted) return;
		const tools = selectableTools();
		await ui.showPlanLaunchMenu(ctx, {
			statusText: "Status: Off — normal tools are active.",
			initialScreen,
			getSelectedNames: () => snapshotPlanModeSelectedNames(tools, toolSelectionSnapshot()),
			toolSummary: (selectedNames) =>
				`When started: ${snapshotPlanModeToolNames(tools, selectedNames, toolSelectionSnapshot()).join(", ")}`,
			tools: tools.map((tool) => {
				const selectable = canSelectToolInPlanMode(tool);
				const policy = toolPolicyLabel(tool);
				const description = tool.description ?? "No description available";
				return {
					name: tool.name,
					description: `${policy} · ${description}`,
					searchText: [policy, description].join(" "),
					disabled: !selectable,
					disabledReason: selectable ? undefined : "Blocked by Plan-mode policy",
				};
			}),
			...lifecycle,
			start: async (signal) => {
				if (signal.aborted || !lifecycle.isCurrent()) return;
				await enterPlanMode(ctx);
				ctx.ui.notify("Plan mode enabled. I will explore and plan, but not modify files.", "info");
			},
			startWithTools: async (names, signal) => {
				if (signal.aborted || !lifecycle.isCurrent()) return;
				await enterPlanMode(ctx, filterAvailableSelectedToolNames(names, tools));
				ctx.ui.notify("Plan mode enabled with the selected tools.", "info");
			},
			settings: (signal) => showSettings(ctx, signal, lifecycle.isCurrent),
		});
	}

	async function showActivePlanMenu(ctx: ExtensionContext) {
		if (!ctx.hasUI) {
			ctx.ui.notify(planStatusText(), "info");
			return;
		}
		const lifecycle = captureMenuLifecycle();
		if (!lifecycle.isCurrent() || lifecycle.signal.aborted) return;
		const ui = await loadInteractiveUi();
		if (!lifecycle.isCurrent() || lifecycle.signal.aborted) return;
		await ui.showActiveImplementationMenu(ctx, {
			statusText: planStatusText(),
			getExportDestination: () => planExports.getDestination(ctx),
			signal: lifecycle.signal,
			isCurrent: lifecycle.isCurrent,
			show: () => showStoredPlan(pi, ctx, state),
			exportPlan: (path, signal) => planExports.export(path, ctx, signal, lifecycle.isCurrent),
			settings: (signal) => showSettings(ctx, signal, lifecycle.isCurrent),
			startNew: async () => {
				await enterPlanMode(ctx);
				ctx.ui.notify("Plan mode enabled. I will explore and plan, but not modify files.", "info");
			},
			clear: async () => {
				await exitPlanMode(ctx);
				ctx.ui.notify("Active implementation plan cleared.", "info");
			},
		});
	}

	async function showSettings(
		ctx: ExtensionContext,
		signal: AbortSignal,
		isCurrent: () => boolean,
	) {
		if (!isCurrent() || signal.aborted) return false;
		const ui = await loadInteractiveUi();
		if (!isCurrent() || signal.aborted) return false;
		const result = await ui.showPlanModeSettings(ctx, {
			tools: selectableTools(),
			signal,
			isCurrent,
			settingsPath: dependencies.settingsPath,
			onSaved: (saved) => {
				if (isCurrent()) settings = saved;
			},
			...(dependencies.readSettings
				? { readSettings: async () => dependencies.readSettings?.() ?? { kind: "missing" } }
				: {}),
		});
		return result.kind === "closed" && "reason" in result && result.reason === "close";
	}

	function captureMenuLifecycle() {
		const sessionGeneration = menuGeneration;
		const planWorkflowGeneration = workflowGeneration;
		const controller = menuController;
		return {
			signal: controller.signal,
			isCurrent: () =>
				sessionGeneration === menuGeneration &&
				planWorkflowGeneration === workflowGeneration &&
				!controller.signal.aborted,
		};
	}

	function activatePlanModeTools() {
		previousTools ??= withoutRequiredPlanModeTools(safeGetActiveTools());
		applyPlanModeTools();
	}

	function applyPlanModeTools() {
		pi.setActiveTools(planModeToolNames());
	}

	function planModeToolNames() {
		const tools = selectableTools();
		if (
			tools.length === 0 &&
			state.selectedToolNames === undefined &&
			state.selectedToolKeys === undefined &&
			settings.defaultPlanTools === undefined
		) {
			return ["read", "bash", PLAN_MODE_QUESTION_TOOL_NAME, PLAN_MODE_COMPLETE_TOOL_NAME];
		}

		const selectedNames = snapshotPlanModeSelectedNames(tools, toolSelectionSnapshot());
		return withRequiredPlanModeTools(
			tools
				.filter((tool) => selectedNames.has(tool.name) && canSelectToolInPlanMode(tool))
				.map((tool) => tool.name),
		);
	}

	function toolSelectionSnapshot() {
		return {
			selectedToolNames: state.selectedToolNames,
			selectedToolKeys: state.selectedToolKeys,
			defaultPlanTools: settings.defaultPlanTools,
		};
	}

	function selectableTools() {
		return safeGetAllTools()
			.filter(
				(tool) =>
					tool.name !== PLAN_MODE_QUESTION_TOOL_NAME && tool.name !== PLAN_MODE_COMPLETE_TOOL_NAME,
			)
			.sort(compareTools);
	}

	function safeGetAllTools() {
		try {
			return pi.getAllTools();
		} catch {
			return [];
		}
	}

	function restoreTools() {
		const restoredTools = previousTools ?? DEFAULT_TOOLS;
		pi.setActiveTools(withoutRequiredPlanModeTools(restoredTools));
		previousTools = undefined;
	}

	function applyPlanThinkingLevel() {
		if (state.manualThinkingLevel) {
			if (pi.getThinkingLevel() !== state.manualThinkingLevel) {
				setPlanThinkingLevel(pi, state.manualThinkingLevel);
			}
			return;
		}
		const configured = configuredThinkingLevel(settings);
		if (!configured) {
			if (!state.previousThinkingLevel && !state.appliedThinkingLevel) return;
			state = {
				...state,
				previousThinkingLevel: undefined,
				appliedThinkingLevel: undefined,
			};
			return;
		}
		const current = pi.getThinkingLevel();
		const previousThinkingLevel = state.appliedThinkingLevel ? state.previousThinkingLevel : current;
		if (current !== configured) setPlanThinkingLevel(pi, configured);
		const appliedThinkingLevel = pi.getThinkingLevel();
		if (state.previousThinkingLevel !== previousThinkingLevel || state.appliedThinkingLevel !== appliedThinkingLevel) {
			state = { ...state, previousThinkingLevel, appliedThinkingLevel };
		}
	}

	function captureManualThinkingLevel() {
		if (!state.appliedThinkingLevel) return;
		const current = pi.getThinkingLevel();
		if (current === state.appliedThinkingLevel) return;
		state = {
			...state,
			manualThinkingLevel: current,
			previousThinkingLevel: undefined,
			appliedThinkingLevel: undefined,
		};
	}

	function restoreThinkingLevel() {
		captureManualThinkingLevel();
		const { appliedThinkingLevel, previousThinkingLevel } = state;
		if (
			appliedThinkingLevel &&
			previousThinkingLevel &&
			pi.getThinkingLevel() === appliedThinkingLevel
		) {
			setPlanThinkingLevel(pi, previousThinkingLevel);
		}
		state = { ...state, appliedThinkingLevel: undefined, previousThinkingLevel: undefined };
	}

	function deactivatePlanModeQuestionTool() {
		const activeTools = safeGetActiveTools();
		const filteredTools = withoutRequiredPlanModeTools(activeTools);
		if (filteredTools.length !== activeTools.length) {
			pi.setActiveTools(filteredTools);
		}
	}

	function safeGetActiveTools() {
		try {
			return pi.getActiveTools();
		} catch {
			return DEFAULT_TOOLS;
		}
	}

	function updateUi(ctx: ExtensionContext) {
		updatePlanModeUi(ctx, state, formatToolSummary);
	}

	function clearUi(ctx: ExtensionContext) {
		clearPlanModeUi(ctx);
	}

	function planStatusText() {
		return formatPlanModeStatusText(state, formatToolSummary);
	}

	function implementationOutcome() {
		return implementationRetentionPreview(configuredImplementationPlanRetention(settings));
	}

	function formatToolSummary() {
		const names = planModeToolNames();
		return `Tools: ${names.length > 0 ? names.join(", ") : "none"}`;
	}

	function toolByName(toolName: string) {
		return safeGetAllTools().find((candidate) => candidate.name === toolName);
	}
}

export { completePlanArguments } from "./command.ts";
export {
	extractProposedPlan,
	latestAssistantText,
	parseProposedPlan,
	stripProposedPlanBlocks,
	stripProposedPlanBlocksFromMessage,
} from "./message-transform.ts";
export { buildPlanModePrompt } from "./prompt.ts";
export { normalizePlanModeQuestionParams } from "./question-tool.ts";
export { withoutPlanModeQuestionTool, withRequiredPlanModeTools } from "./required-tools.ts";
export { normalizePlanModeSettings, readPlanModeSettings } from "./settings.ts";
export { canSelectToolInPlanMode, classifyPlanModeTool, isSafeCommand } from "./tool-policy.ts";
