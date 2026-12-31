import { IMAGE_ATTACHMENT_LIMITS, IMAGE_VISION_RESULT_TYPE, ImageAttachmentDraft, draftAttachmentText, parseImagePaths, parseAudioPath, attachmentLabel, attachmentDescription, type AttachmentMessage, type ImageSubmission, type ImageVisionResult } from "../../core/image-attachments.ts";
/**
 * Interactive mode for the coding agent.
 * Handles TUI rendering and user interaction, delegating business logic to AgentSession.
 */

import * as crypto from "node:crypto";
import { PERMISSION_MODE_LABELS, PERMISSION_MODES } from "../../core/permission-mode.ts";
import { canonicalSessionDirectory } from "../../core/session-execution-profile.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, ThinkingLevel } from "@super-pi/agent-core";
import { authPromptDefaultIndex, type AuthEvent, type AuthPrompt } from "@super-pi/ai";
import {
	getStreamedToolArgumentOwnership,
	type AssistantMessage,
	type ImageContent,
	type Model,
	type StreamedToolArgumentOwnership,
} from "@super-pi/ai/compat";
import type {
	AutocompleteItem,
	AutocompleteProvider,
	EditorComponent,
	Keybinding,
	KeyId,
	MarkdownTheme,
	OverlayHandle,
	OverlayOptions,
	SlashCommand,
	Terminal,
} from "@super-pi/tui";
import * as TuiLayouts from "@super-pi/tui";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	fuzzyFilter,
	getCapabilities,
	hyperlink,
	Markdown,
	matchesKey,
	ProcessTerminal,
	RetainedContainer,
	type RetainedItem,
	type RetainedRenderContext,
	Spacer,
	setKeybindings,
	Text,
	TruncatedText,
	type TUI,
	TuiRenderInstrumentation,
	TuiAltScreen,
	visibleWidth,
	ViewportContainer,
} from "@super-pi/tui";
import chalk from "chalk";
import { spawn, spawnSync } from "child_process";
import {
	APP_NAME,
	APP_TITLE,
	CONFIG_DIR_NAME,
	getAgentDir,
	getAuthPath,
	getDebugLogPath,
	getDocsPath,
	getShareViewerUrl,
	VERSION,
} from "../../config.ts";
import { type AgentSession, type AgentSessionEvent, type AudioDraft, parseSkillBlock } from "../../core/agent-session.ts";
import type { ToolResultPresentation } from "../../core/tool-result-presentation.ts";
import { type AgentSessionRuntime, SessionImportFileNotFoundError } from "../../core/agent-session-runtime.ts";
import { DEFAULT_THINKING_LEVEL } from "../../core/defaults.ts";
import {
	type CacheOverlapEstimate,
	CacheOverlapCursor,
	collectCacheOverlapEstimates,
	computeCacheOverlapTotals,
} from "../../core/cache-stats.ts";
import { codexFullRequestNotice, getCacheTurnProfile, latestCodexRequestSummary } from "../../core/cache-turn-profile.ts";
import { formatAstraModeUsage } from "../../core/astra-mode-usage.ts";
import type {
	AutocompleteProviderFactory,
	EditorFactory,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIConfirmOptions,
	ExtensionUIDialogOptions,
	ExtensionUISelectOptions,
	ExtensionWidgetOptions,
	MarkdownTransformer,
	ProjectTrustContext,
	ToolRenderers,
	WorkingIndicatorOptions,
} from "../../core/extensions/index.ts";
import { FooterDataProvider, type ReadonlyFooterDataProvider } from "../../core/footer-data-provider.ts";
import { configureHttpDispatcher, formatHttpIdleTimeoutMs } from "../../core/http-dispatcher.ts";
import { type AppKeybinding, KeybindingsManager } from "../../core/keybindings.ts";
import { createCompactionSummaryMessage, type CustomMessage } from "../../core/messages.ts";
import { isLocalCompactionMaintenance } from "../../core/compaction/normalize-checkpoint.ts";
import {
	defaultModelPerProvider,
	findExactModelReferenceMatch,
	resolveModelScopeFromModels,
} from "../../core/model-resolver.ts";
import { CredentialSynchronizationError } from "../../core/model-runtime.ts";
import { DefaultPackageManager } from "../../core/package-manager.ts";
import type { ResourceDiagnostic } from "../../core/resource-loader.ts";
import { formatMissingSessionCwdPrompt, MissingSessionCwdError } from "../../core/session-cwd.ts";
import { SessionListCache } from "../../core/session-list-cache.ts";
import { type SessionEntry, SessionManager, sessionEntryToContextMessages, treeNavigationLeafId } from "../../core/session-manager.ts";
import { startedVerification, swarmRecoveryNotice, VERIFICATION_START } from "../../core/swarm/delivery-history.ts";
import { formatToolResultBudgetStatus, parseToolResultBudgetCommand } from "../../core/tool-result-budget-status.ts";
import { formatAutoCompactionStatus, parseAutoCompactionPercentage } from "../../core/auto-compaction-status.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";
import type { SourceInfo } from "../../core/source-info.ts";
import { isInstallTelemetryEnabled } from "../../core/telemetry.ts";
import type { TruncationResult } from "../../core/tools/truncate.ts";
import { hasTrustRequiringProjectResources, ProjectTrustConflictError, ProjectTrustStore } from "../../core/trust-manager.ts";
import { getUsageCostBreakdown } from "../../core/usage-totals.ts";
import { getChangelogPath, getNewEntries, normalizeChangelogLinks, parseChangelog } from "../../utils/changelog.ts";
import { copyToClipboard, readClipboardText } from "../../utils/clipboard.ts";
import { readClipboardImage } from "../../utils/clipboard-image.ts";
import { initializeTerminalImageTranscoder } from "../../utils/image-convert.ts";
import { refreshModelCatalogs } from "../../utils/abort.ts";
import { parseGitUrl } from "../../utils/git.ts";
import { formatLocaleInteger } from "../../utils/number-format.ts";
import { openBrowser } from "../../utils/open-browser.ts";
import { getCwdRelativePath } from "../../utils/paths.ts";
import { getPiUserAgent } from "../../utils/pi-user-agent.ts";
import { killTrackedDetachedChildren } from "../../utils/shell.ts";
import { loadAllHighlightLanguages } from "../../utils/syntax-highlight.ts";
import { ensureTool } from "../../utils/tools-manager.ts";
import { MarkdownLinks } from "./markdown-links.ts";
import { ArminComponent } from "./components/armin.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import { CodePaintQueue } from "./components/code-paint.ts";
import { BashExecutionComponent } from "./components/bash-execution.ts";
import { BorderedLoader } from "./components/bordered-loader.ts";
import { BranchSummaryMessageComponent } from "./components/branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "./components/compaction-summary-message.ts";
import { CustomEditor } from "./components/custom-editor.ts";
import { CustomEntryComponent } from "./components/custom-entry.ts";
import { CustomMessageComponent } from "./components/custom-message.ts";
import { isTaskCompletion } from "../../core/tasks/managed-tasks.ts";
import { DaxnutsComponent } from "./components/daxnuts.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { EarendilAnnouncementComponent } from "./components/earendil-announcement.ts";
import { ExtensionEditorComponent } from "./components/extension-editor.ts";
import { ExtensionInputComponent } from "./components/extension-input.ts";
import { ExtensionSelectorComponent } from "./components/extension-selector.ts";
import { MENU_OVERLAY, MenuPanel } from "./components/menu-panel.ts";
import { InteractionPanel } from "./components/interaction-panel.ts";
import { sanitizeDialogChoice, sanitizeDialogText } from "./components/selector-text.ts";
import { FooterComponent, formatTokens } from "./components/footer.ts";
import { formatKeyText, keyDisplayText, keyHint, keyText, rawKeyHint } from "./components/keybinding-hints.ts";
import { LoginDialogComponent } from "./components/login-dialog.ts";
import { createMermaidMarkdownTransformer } from "./components/mermaid.ts";
import { PickerPanel } from "./components/picker-panel.ts";
import { ModelSelectorComponent } from "./components/model-selector.ts";
import {
	type AuthSelectorProvider,
	formatAuthSelectorProviderType,
	OAuthSelectorComponent,
} from "./components/oauth-selector.ts";
import { ScopedModelsSelectorComponent } from "./components/scoped-models-selector.ts";
import { SessionSelectorComponent } from "./components/session-selector.ts";
import { SettingsSelectorComponent } from "./components/settings-selector.ts";
import { SkillInvocationMessageComponent } from "./components/skill-invocation-message.ts";
import { ThinkingSelectorComponent } from "./components/thinking-selector.ts";
import {
	BranchSummaryStatusIndicator,
	CompactionStatusIndicator,
	RetryStatusIndicator,
	type StatusIndicator,
	WorkingStatusIndicator,
} from "./components/status-indicator.ts";
import {
	getReadGroupingDisposition,
	isGroupableReadCall,
	ReadToolGroupComponent,
	replaceToolPlaceholder,
	ToolExecutionComponent,
	archivedControlCall,
	UNDISPATCHED_TOOL_CALL,
} from "./components/tool-execution.ts";
import { TreeSelectorComponent } from "./components/tree-selector.ts";
import { TrustSelectorComponent } from "./components/trust-selector.ts";
import { FILE_RESULT_ENTRY, parseFileResultEnvelope, parseFileResultPayload } from "../../core/files/file-result-protocol.ts";
import { WorkerDock } from "./components/worker-dock.ts";
import { UserMessageComponent } from "./components/user-message.ts";
import { UserMessageSelectorComponent } from "./components/user-message-selector.ts";
import { editInExternalEditor } from "./external-editor.ts";
import {
	CHANGELOG_VERSION_HEADING_PATTERN,
 TOOL_HOOK_DIAGNOSTIC_CONTROL_PATTERN,
	GIT_PACKAGE_PATH_PATTERN,
	JAVASCRIPT_INDEX_SUFFIX_PATTERN,
	NAME_COMMAND_PREFIX_PATTERN,
	NPM_PACKAGE_PATH_PATTERN,
	NPM_PACKAGE_ROOT_PATTERN,
	PATH_BACKSLASH_PATTERN,
	SHELL_ARGUMENT_APOSTROPHE_PATTERN,
	SHELL_ARGUMENT_UNSAFE_CHARACTER_PATTERN,
	TYPESCRIPT_INDEX_SUFFIX_PATTERN,
	WHITESPACE_CHARACTER_PATTERN,
	WHITESPACE_RUN_PATTERN,
} from "./interactive-mode-regex.ts";
import { getModelSearchText } from "./model-search.ts";
import { ProgramStatusReporter } from "./program-status-reporter.ts";
import {
	getAvailableThemes,
	getAvailableThemesWithPaths,
	getEditorTheme,
	getMarkdownTheme,
	getThemeByName,
	offThemeChange,
	onThemeChange,
	setRegisteredThemes,
	stopThemeWatcher,
	Theme,
	type ThemeColor,
	theme,
} from "./theme/theme.ts";
import { InteractiveThemeController } from "./theme/theme-controller.ts";

const NOOP_EXTENSION_TERMINAL_INPUT_UNSUBSCRIBE = (): void => {};

/** Interface for components that can be expanded/collapsed */
interface Expandable {
	setExpanded(expanded: boolean): void;
}

interface ToolResultDiscoveryRegistration {
	component: ToolExecutionComponent | ReadToolGroupComponent;
	sourceContent: readonly unknown[];
	generation: number;
	identity: string | undefined;
	ambiguous: boolean;
}

const MAX_TOOL_RESULT_DISCOVERIES = 128;
// An archived native error must not acquire the renderer of a later registration.
const ARCHIVED_CONTROL_RENDERERS: ToolRenderers = Object.freeze({});
const EMPTY_CONTROL_ARGS = Object.freeze({});

function isExpandable(obj: unknown): obj is Expandable {
	return typeof obj === "object" && obj !== null && "setExpanded" in obj && typeof obj.setExpanded === "function";
}

/** Plain transcript output participating in in-place padding changes. */
class OutputText extends Text {
	setOutputPad(outputPad: number): void {
		this.setPaddingX(outputPad);
	}
}

class OutputTruncatedText extends TruncatedText {
	setOutputPad(outputPad: number): void {
		this.setPaddingX(outputPad);
	}
}

class ExpandableText extends Text implements Expandable {
	private readonly getCollapsedText: () => string;
	private readonly getExpandedText: () => string;

	constructor(
		getCollapsedText: () => string,
		getExpandedText: () => string,
		expanded = false,
		paddingX = 0,
		paddingY = 0,
	) {
		super(expanded ? getExpandedText() : getCollapsedText(), paddingX, paddingY);
		this.getCollapsedText = getCollapsedText;
		this.getExpandedText = getExpandedText;
	}

	setExpanded(expanded: boolean): void {
		this.setText(expanded ? this.getExpandedText() : this.getCollapsedText());
	}
}

type CompactionQueuedMessage = {
	images?: ImageContent[];
	submission?: ImageSubmission;
	text: string;
	mode: "steer" | "followUp";
};

type RenderSessionItem = AgentMessage | Extract<SessionEntry, { type: "custom" | "message" }>;

function isCustomSessionEntry(item: RenderSessionItem): item is Extract<SessionEntry, { type: "custom" }> {
	return "type" in item && item.type === "custom";
}

const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN"]);

function isDeadTerminalError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) {
		return false;
	}
	const code = (error as NodeJS.ErrnoException).code;
	return code !== undefined && DEAD_TERMINAL_ERROR_CODES.has(code);
}

function isUnknownModel(model: Model<any> | undefined): boolean {
	return !!model && model.provider === "unknown" && model.id === "unknown" && model.api === "unknown";
}

function quoteIfNeeded(value: string): string {
	if (value.length > 0 && !SHELL_ARGUMENT_UNSAFE_CHARACTER_PATTERN.test(value)) {
		return value;
	}
	return `'${value.replace(SHELL_ARGUMENT_APOSTROPHE_PATTERN, `'\\''`)}'`;
}

function removeTemporaryShareFile(filePath: string): void {
	try {
		fs.unlinkSync(filePath);
	} catch {
		// Ignore cleanup errors.
	}
}

export function formatResumeCommand(sessionManager: SessionManager): string | undefined {
	if (!process.stdout.isTTY) return undefined;
	if (!sessionManager.isPersisted()) return undefined;

	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile || !fs.existsSync(sessionFile)) return undefined;

	const args = [APP_NAME];
	if (!sessionManager.usesDefaultSessionDir()) {
		args.push("--session-dir", quoteIfNeeded(sessionManager.getSessionDir()));
	}
	const outsideDirectory = path.relative(sessionManager.getSessionDir(), path.dirname(sessionFile)) !== "";
	args.push("--session", outsideDirectory ? quoteIfNeeded(sessionFile) : sessionManager.getSessionId());
	return args.join(" ");
}

function hasDefaultModelProvider(providerId: string): providerId is keyof typeof defaultModelPerProvider {
	return providerId in defaultModelPerProvider;
}

type LoginProviderCompletionOption = {
	id: string;
	name: string;
	authTypes: AuthSelectorProvider["authType"][];
};

const AUTH_TYPE_ORDER = { oauth: 0, api_key: 1 } satisfies Record<AuthSelectorProvider["authType"], number>;

function createFuzzyAutocompleteItems<T>(
	items: T[],
	prefix: string,
	getSearchText: (item: T) => string,
	toAutocompleteItem: (item: T) => AutocompleteItem,
): AutocompleteItem[] | null {
	const filtered = fuzzyFilter(items, prefix, getSearchText);
	if (filtered.length === 0) return null;
	return filtered.map(toAutocompleteItem);
}

function getLoginProviderCompletionOptions(
	providerOptions: readonly AuthSelectorProvider[],
): LoginProviderCompletionOption[] {
	const byId = new Map<string, LoginProviderCompletionOption>();
	for (const provider of providerOptions) {
		const existing = byId.get(provider.id);
		if (existing) {
			if (!existing.authTypes.includes(provider.authType)) {
				existing.authTypes.push(provider.authType);
				existing.authTypes.sort((a, b) => AUTH_TYPE_ORDER[a] - AUTH_TYPE_ORDER[b]);
			}
			continue;
		}
		byId.set(provider.id, {
			id: provider.id,
			name: provider.name,
			authTypes: [provider.authType],
		});
	}
	return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function getLoginProviderSearchText(provider: LoginProviderCompletionOption): string {
	const authTypes = provider.authTypes
		.map((authType) => `${authType} ${formatAuthSelectorProviderType(authType)}`)
		.join(" ");
	return `${provider.id} ${provider.name} ${authTypes}`;
}

function formatLoginProviderCompletionDescription(provider: LoginProviderCompletionOption): string {
	const authTypes = provider.authTypes.map(formatAuthSelectorProviderType).join("/");
	return provider.name === provider.id ? authTypes : `${provider.name} · ${authTypes}`;
}

/**
 * Options for InteractiveMode initialization.
 */
export interface InteractiveModeOptions {
	/** Providers that were migrated to auth.json (shows warning) */
	migratedProviders?: string[];
	/** Warning message if session model couldn't be restored */
	modelFallbackMessage?: string;
	/** Cwd to trust after reload if it gained a .sp directory during this implicitly trusted session. */
	autoTrustOnReloadCwd?: string;
	/** Initial message to send on startup (can include @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Additional messages to send after the initial message */
	initialMessages?: string[];
	/** Force verbose startup (overrides quietStartup setting) */
	verbose?: boolean;
}

interface InteractiveTuiOptions {
	showHardwareCursor: boolean;
	logDirectory: string;
	terminal?: Terminal;
	onRightClickPaste?: () => void;
}

/** Composition root for the interactive terminal renderer (fullscreen, alternate screen). */
export function createInteractiveTui(options: InteractiveTuiOptions): TuiAltScreen {
	return new TuiAltScreen(options.terminal ?? new ProcessTerminal(), options.showHardwareCursor, options.logDirectory, {
		scrollToBottomHint: true,
		openUrl: openBrowser,
		onRightClickPaste: options.onRightClickPaste,
	});
}

/**
 * Stable forwarding surface for components that outlive a Main/Alt renderer.
 * Every callable is allocated once with the facade and resolves the renderer at
 * invocation time, so capturing a method never captures an obsolete renderer.
 */
export class InteractiveTuiReference implements TUI {
	private readonly getCurrentTui: () => TUI;

	constructor(getTui: () => TUI) {
		this.getCurrentTui = getTui;
	}

	get mode(): TUI["mode"] { return this.getCurrentTui().mode; }
	get children(): TUI["children"] { return this.getCurrentTui().children; }
	set children(children: TUI["children"]) { this.getCurrentTui().children = children; }
	get terminal(): TUI["terminal"] { return this.getCurrentTui().terminal; }
	set terminal(terminal: TUI["terminal"]) { this.getCurrentTui().terminal = terminal; }
	get onDebug(): TUI["onDebug"] { return this.getCurrentTui().onDebug; }
	set onDebug(onDebug: TUI["onDebug"]) { this.getCurrentTui().onDebug = onDebug; }
	get fullRedraws(): number { return this.getCurrentTui().fullRedraws; }
	get [TuiLayouts.VIEWPORT_TUI](): true | undefined {
		return TuiLayouts.isViewportTUI(this.getCurrentTui()) ? true : undefined;
	}

	readonly addChild = (component: Parameters<TUI["addChild"]>[0]): void => this.getCurrentTui().addChild(component);
	readonly removeChild = (component: Parameters<TUI["removeChild"]>[0]): void =>
		this.getCurrentTui().removeChild(component);
	readonly clear = (): void => this.getCurrentTui().clear();
	readonly invalidate = (): void => this.getCurrentTui().invalidate();
	readonly render = (width: Parameters<TUI["render"]>[0]): ReturnType<TUI["render"]> =>
		this.getCurrentTui().render(width);
	readonly getShowHardwareCursor = (): boolean => this.getCurrentTui().getShowHardwareCursor();
	readonly setShowHardwareCursor = (enabled: Parameters<TUI["setShowHardwareCursor"]>[0]): void =>
		this.getCurrentTui().setShowHardwareCursor(enabled);
	readonly getClearOnShrink = (): boolean => this.getCurrentTui().getClearOnShrink();
	readonly setClearOnShrink = (enabled: Parameters<TUI["setClearOnShrink"]>[0]): void =>
		this.getCurrentTui().setClearOnShrink(enabled);
	readonly setRenderInstrumentation = (instrumentation: Parameters<TUI["setRenderInstrumentation"]>[0]): void =>
		this.getCurrentTui().setRenderInstrumentation(instrumentation);
	readonly setFocus = (component: Parameters<TUI["setFocus"]>[0]): void => this.getCurrentTui().setFocus(component);
	readonly showOverlay = (
		component: Parameters<TUI["showOverlay"]>[0],
		options?: Parameters<TUI["showOverlay"]>[1],
	): ReturnType<TUI["showOverlay"]> => this.getCurrentTui().showOverlay(component, options);
	readonly hideOverlay = (): void => this.getCurrentTui().hideOverlay();
	readonly hasOverlay = (): boolean => this.getCurrentTui().hasOverlay();
	readonly start = (): void => this.getCurrentTui().start();
	readonly stop = (options?: Parameters<TUI["stop"]>[0]): ReturnType<TUI["stop"]> =>
		this.getCurrentTui().stop(options);
	readonly dispose = (options?: Parameters<TUI["dispose"]>[0]): ReturnType<TUI["dispose"]> =>
		this.getCurrentTui().dispose(options);
	readonly renderNow = (force?: Parameters<TUI["renderNow"]>[0]): void => this.getCurrentTui().renderNow(force);
	readonly requestRender = (force?: Parameters<TUI["requestRender"]>[0]): void =>
		this.getCurrentTui().requestRender(force);
	readonly flushTerminalFrames = (): ReturnType<TUI["flushTerminalFrames"]> =>
		this.getCurrentTui().flushTerminalFrames();
	readonly addInputListener = (
		listener: Parameters<TUI["addInputListener"]>[0],
	): ReturnType<TUI["addInputListener"]> => this.getCurrentTui().addInputListener(listener);
	readonly removeInputListener = (listener: Parameters<TUI["removeInputListener"]>[0]): void =>
		this.getCurrentTui().removeInputListener(listener);
	readonly onTerminalColorSchemeChange = (
		listener: Parameters<TUI["onTerminalColorSchemeChange"]>[0],
	): ReturnType<TUI["onTerminalColorSchemeChange"]> => this.getCurrentTui().onTerminalColorSchemeChange(listener);
	readonly setTerminalColorSchemeNotifications = (
		enabled: Parameters<TUI["setTerminalColorSchemeNotifications"]>[0],
	): void => this.getCurrentTui().setTerminalColorSchemeNotifications(enabled);
	readonly queryTerminalBackgroundColor = (
		options: Parameters<TUI["queryTerminalBackgroundColor"]>[0],
	): ReturnType<TUI["queryTerminalBackgroundColor"]> => this.getCurrentTui().queryTerminalBackgroundColor(options);
	readonly queryTerminalColorScheme = (
		options: Parameters<TUI["queryTerminalColorScheme"]>[0],
	): ReturnType<TUI["queryTerminalColorScheme"]> => this.getCurrentTui().queryTerminalColorScheme(options);
	readonly setLayoutRoot = (component: Component | undefined): void => {
		const tui = this.getCurrentTui();
		if (!TuiLayouts.isViewportTUI(tui)) throw new Error("Current TUI does not support a layout root");
		tui.setLayoutRoot(component);
	};
}

export function createInteractiveTuiReference(getTui: () => TUI): TUI {
	return new InteractiveTuiReference(getTui);
}

function getStreamedToolArgsGeneration(
	content: object,
	event: object,
): string | number | undefined {
	const eventGeneration = (event as { toolArgsGeneration?: unknown }).toolArgsGeneration;
	if (typeof eventGeneration === "number") return eventGeneration;
	const transient = content as { toolArgsGeneration?: unknown; partialJson?: unknown; partialArgs?: unknown };
	if (typeof transient.toolArgsGeneration === "number") return transient.toolArgsGeneration;
	if (typeof transient.partialJson === "string") return transient.partialJson;
	return typeof transient.partialArgs === "string" ? transient.partialArgs : undefined;
}

export class InteractiveMode {
	private runtimeHost: AgentSessionRuntime;
	private resumeListCache?: SessionListCache;
	private cacheOverlapCursor: CacheOverlapCursor | undefined;
	private renderer: TuiAltScreen;
	private ui: TUI;
	private tuiLifecycleGeneration = 0;
	private extensionUiGeneration = 0;
	private loadedResourcesContainer: Container;
	private chatContainer: RetainedContainer;
	private documentContainer: ViewportContainer;
	private transcriptScrollView: TuiLayouts.ScrollView | undefined;
	private fullscreenLayoutRoot: Component | undefined;
	private pendingMessagesContainer: Container;
	private statusContainer: Container;
	private defaultEditor: CustomEditor;
	private editor: EditorComponent;
	private editorComponentFactory: EditorFactory | undefined;
	private autocompleteProvider: AutocompleteProvider | undefined;
	private autocompleteProviderWrappers: AutocompleteProviderFactory[] = [];
	private fdPath: string | undefined;
	private editorContainer: Container;
	private activeSelectorToken?: object;
	private activeSelectorDispose?: () => void;
	private footer: FooterComponent;
	private footerContainer: Container;
	private footerDataProvider: FooterDataProvider;
	// Stored so the same manager can be injected into custom editors, selectors, and extension UI.
	private keybindings: KeybindingsManager;
	private version: string;
	private isInitialized = false;
	private initializationGeneration = 0;
	private initializedGeneration = 0;
	private releaseHighlightWait?: () => void;
	private stopCompleted = false;
	private stopOperation: Promise<void> | undefined;
	private onInputCallback?: (text: string) => void;
	private pendingUserInputs: string[] = [];
	private clipboardPending = false;
	private compactionQueueFlushing = false;
	private imageSubmissionRecovery: { state: "pending" | "failed"; text: string; images: ImageContent[]; submission: ImageSubmission; error?: string } | undefined;
	private clipboardAbort: AbortController | undefined;
	private readonly fallbackAttachmentText = new Text("", 0, 0);
	private getAttachmentEditor(): CustomEditor | undefined {
		// Extensions can load a different module instance of CustomEditor.
		const editor = this.editor as Partial<CustomEditor> | undefined;
		return typeof editor?.setAttachmentIds === "function" && typeof editor.setAttachmentText === "function" ? editor as CustomEditor : undefined;
	}
	private audioDraft?: { cancel: AbortController; modelSignal: AbortSignal; ready?: AudioDraft; pending?: boolean; pendingText?: string };
	private readonly onAudioModelChange = (): void => {
		const draft = this.audioDraft;
		if (!draft?.modelSignal.aborted) return;
		this.cancelAudioDraft();
		if (draft.pendingText && !this.editor.getText()) this.editor.setText(draft.pendingText);
		this.showWarning("模型已切换，音频草稿已取消。需要时请用 /audio 重新添加。");
	};
	private readonly refreshImageDraft = (): void => {
		const items = this.imageDraft.items;
		const editor = this.getAttachmentEditor();
		editor?.setAttachmentIds(items);
		let text = draftAttachmentText(items, editor?.selectedAttachmentId);
		const draft = this.audioDraft;
		if (draft) {
			const audio = draft.ready?.audio;
			text += (items.length ? "\n" : "") + "[音频 · " + (audio ? attachmentLabel(audio.source ?? "WAV") + " · " +
				audio.durationSeconds + " 秒 · " + (draft.pending ? "正在预检" : "输入正文后回车发送") : "正在读取") + " · /audio-clear 取消]\n";
		}
		if (items.length) text += editor ? `正文开头 ${this.keybindings.getKeys("tui.editor.cursorLeft").join("/")} 选择图片 · ${this.keybindings.getKeys("tui.editor.deleteCharBackward").join("/")} / ${this.keybindings.getKeys("tui.editor.deleteCharForward").join("/")} 删除` : "当前编辑器不支持图片选择；/image-remove 序号 删除";
		const recovery = this.imageSubmissionRecovery;
		if (recovery) text += `\n[上次提交 · ${recovery.submission.attachments.length} 张图片 · ${recovery.state === "pending" ? "正在预检 · 尚未接受" : `未被接受：${attachmentLabel(recovery.error ?? "")} · /image-recover 恢复到空草稿 · /image-discard 取消`}]`;
		if (editor) { editor.setAttachmentText(text); this.fallbackAttachmentText.setText(""); }
		else this.fallbackAttachmentText.setText(text);
		this.ui?.requestRender();
	};
	private readonly removeDraftAttachment = (id: string): void => {
		const items = this.imageDraft.items;
		for (let i = 0; i < items.length; i++) {
			if (items[i].id === id) {
				if (items[i].source === "clipboard" && items[i].state === "preparing") this.clipboardAbort?.abort();
				this.imageDraft.remove(i); return;
			}
		}
	};
	private readonly imageDraft = new ImageAttachmentDraft(this.refreshImageDraft);
	private activeStatusIndicator: StatusIndicator | undefined = undefined;
	private workingMessage: string | undefined = undefined;
	private workingVisible = true;
	private workingIndicatorOptions: WorkingIndicatorOptions | undefined = undefined;
	private readonly defaultWorkingMessage = "Working...";
	private readonly defaultHiddenThinkingLabel = "Thinking...";
	private hiddenThinkingLabel = this.defaultHiddenThinkingLabel;

	private lastSigintTime = 0;
	private lastEscapeTime = 0;
	private changelogMarkdown: string | undefined = undefined;
	private startupNoticesShown = false;

	// Status line tracking (for mutating immediately-sequential status updates)
	private lastStatusSpacer: Spacer | undefined = undefined;
	private lastStatusText: Text | undefined = undefined;

	// Streaming message tracking
	private codePaintQueue?: CodePaintQueue;
	private streamingComponent: AssistantMessageComponent | undefined = undefined;
	private streamingMessage: AssistantMessage | undefined = undefined;
	private streamingItem: RetainedItem | undefined = undefined;
	private streamingItemId: string | undefined;
	private streamingItemVersion = 0;
	private nextTranscriptItemNumber = 0;
	private readonly renderInstrumentation = new TuiRenderInstrumentation();
	private readonly transcriptRenderContext: RetainedRenderContext = {
		themeVersion: 0,
		rendererVersion: 1,
		expandVersion: 0,
		settingsVersion: 0,
	};
	private readonly getTranscriptRenderContext = (): Readonly<RetainedRenderContext> => this.transcriptRenderContext;
	private readonly invalidateRetainedToolVisual = (component: ToolExecutionComponent | ReadToolGroupComponent): void => {
		this.chatContainer.invalidateRetainedChild(component);
	};
	private readonly invalidateRetainedReadGroupVisual = (component: ReadToolGroupComponent): void => {
		this.chatContainer.invalidateRetainedChild(component);
		this.ui.requestRender();
	};
	private readonly handleLifecyclePromiseRejection = (error: unknown): void => {
		if (this.isShuttingDown || this.stopOperation !== undefined || this.stopCompleted) {
			// Cleanup failures must remain visible without reacquiring closed UI owners.
			process.exitCode = 1;
			console.error(error);
			return;
		}
		try {
			this.showError(error instanceof Error ? error.message : String(error));
		} catch {
			console.error(error);
		}
	};
	private readonly handleSessionEvent = (event: AgentSessionEvent): void | Promise<void> => this.handleEvent(event);
	private readonly handleSessionEventRejection = (error: unknown): void => this.handleLifecyclePromiseRejection(error);
	private readonly handleSuspendAction = (): void => this.observeLifecyclePromise(this.handleCtrlZ());
	private readonly handleExternalEditorAction = (): void =>
		this.observeLifecyclePromise(this.handleOpenExternalEditor());
	private readonly handleCopyMessageAction = (): void =>
		this.observeLifecyclePromise(this.handleCopyCommand({ flashConfirmation: true }));
	private readonly handleClipboardPasteAction = (): void =>
		this.observeLifecyclePromise(this.handleClipboardPaste());
	private readonly handleShutdownAction = (): void => this.observeLifecyclePromise(this.shutdown());
	private readonly handleThemeChange = (): void => {
		this.ui.invalidate();
		this.invalidateCoveredThemeComponents();
		this.updateEditorBorderColor();
		this.ui.requestRender();
	};

	// Overlays stay mounted and are already invalidated by the TUI. Selectors,
	// login prompts and reload panels can temporarily replace the editor instead.
	private invalidateCoveredThemeComponents(): void {
		const mounted = this.editorContainer.children;
		if (!mounted.includes(this.editor)) this.editor.invalidate();
		if (this.editor !== this.defaultEditor && !mounted.includes(this.defaultEditor)) this.defaultEditor.invalidate();
		if (this.activeLoginDialog && !mounted.includes(this.activeLoginDialog)) this.activeLoginDialog.invalidate();
		if (this.extensionEditor && !mounted.includes(this.extensionEditor)) this.extensionEditor.invalidate();
	}
	private readonly ignoreSuspendSigint = (): void => {};
	private readonly handleSuspendContinue = (): void => {
		const generation = this.activeSuspendGeneration;
		if (generation === 0) return;
		const lifecycleGeneration = this.activeSuspendLifecycleGeneration;
		this.clearActiveSuspend(generation);
		if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
		this.workerDock?.resume();
		this.ui.start();
		this.ui.requestRender(true);
	};

	private observeLifecyclePromise(promise: Promise<void>): void {
		void promise.then(undefined, this.handleLifecyclePromiseRejection);
	}

	// Grouped Read calls intentionally map multiple ids to one component.
	private pendingTools = new Map<string, ToolExecutionComponent | ReadToolGroupComponent>();
	private deferredControls?: Map<string, string>;
	private pendingToolResultDiscoveries: Map<string, ToolResultDiscoveryRegistration> | undefined;
	private attachedToolResultDiscoveries: Map<string, ToolResultDiscoveryRegistration> | undefined;
	private toolResultBudgetUiGeneration = 0;
	private toolResultBudgetRediscoveryPasses = 0;
	private toolResultBudgetRediscoveryComponentProbes = 0;
	private toolResultDiscoveryRegistrationObjectsCreated = 0;
	private toolResultDiscoveryPendingMapsCreated = 0;
	private toolResultDiscoveryAttachedMapsCreated = 0;
	private toolResultDiscoveryRegistrationsAttached = 0;
	private toolResultDiscoveryPendingHighWaterMark = 0;
	private toolResultDiscoveryAttachedHighWaterMark = 0;
	private toolResultDiscoveryTotalHighWaterMark = 0;
	private toolResultDiscoveryAttachedCapacityEvictions = 0;
	private toolResultDiscoveryAmbiguityRemovals = 0;
	private toolResultDiscoveryPendingCompletionReleases = 0;
	private toolResultDiscoveryPendingTeardownReleases = 0;
	private toolResultDiscoveryAttachedTeardownReleases = 0;
	private toolResultDiscoveryCanonicalV1RetainedInvalidations = 0;
	private toolResultDiscoveryCanonicalHistoryResetReleases = 0;
	private toolResultDiscoveryCanonicalHistoryResetUniqueComponentRefreshes = 0;
	private toolResultDiscoveryCanonicalPayloadRefreshes = 0;
	private toolResultDiscoveryCanonicalPayloadRefreshSkips = 0;
	private toolResultDiscoveryCanonicalPayloadConservativeHandlerRefreshes = 0;
	private toolResultDiscoveryCanonicalPayloadReplacementRefreshes = 0;
	private toolResultDiscoveryCanonicalPayloadHostFinalizationRefreshes = 0;
	private lastReadToolGroup?: ReadToolGroupComponent;
	private deferredReadPlaceholders = new Map<string, Container>();
	private deferredReadExecutions = new Map<string, {
		args?: any;
		started?: boolean;
		result?: any;
		resultIsError: boolean;
		durationMs?: number;
		isPartial?: boolean;
		ended?: boolean;
	}>();
	private streamedToolIds = new Set<string>();

	// Tool output expansion state
	private toolOutputExpanded = false;

	// Thinking block visibility state
	private hideThinkingBlock = false;
	private expandSwarmThinking = false;
	private outputPad = 1;
	private readonly mermaidMarkdownTransformer: MarkdownTransformer = createMermaidMarkdownTransformer({
		getMode: () => this.settingsManager.getMermaidRenderingMode(),
		theme,
	});

	// Skill commands: command name -> skill file path
	private skillCommands = new Map<string, string>();

	// Agent subscription unsubscribe function
	private unsubscribe?: () => void;
	private signalCleanupHandlers: Array<() => void> = [];

	// Track if editor is in bash mode (text starts with !)
	private isBashMode = false;

	// Track current bash execution component
	private bashComponent: BashExecutionComponent | undefined = undefined;

	// Track pending bash components (shown in pending area, moved to chat on submit)
	private pendingBashComponents: BashExecutionComponent[] = [];

	// Auto-compaction state
	private autoCompactionEscapeHandler?: () => void;
	private readonly onCompactionEscape = (): void => { if (!this.returnToBottomOnEscape()) this.session.abortCompaction(); };

	// Auto-retry state
	private retryEscapeHandler?: () => void;
	private retryCandidate?: AssistantMessageComponent;
	private readonly onRetryEscape = (): void => { if (!this.returnToBottomOnEscape()) this.session.abortRetry(); };

	// Messages queued while compaction is running
	private compactionQueuedMessages: CompactionQueuedMessage[] = [];

	// Shutdown state
	private shutdownRequested = false;
	private readonly programStatus = new ProgramStatusReporter(
		() => this.ui.terminal,
		() => this.sessionManager.getSessionName(),
	);

	// Extension UI state
	private extensionSelectorOverlay: OverlayHandle | undefined;
 private extensionSelectorCancel: (() => void) | undefined;
	private extensionInputCancel: (() => void) | undefined;
	private extensionInputOverlay?: OverlayHandle;
	private extensionSelector: ExtensionSelectorComponent | InteractionPanel | MenuPanel | undefined = undefined;
	private extensionInput: ExtensionInputComponent | undefined = undefined;
	private extensionEditor: ExtensionEditorComponent | undefined = undefined;
	private activeLoginDialog: LoginDialogComponent | undefined = undefined;
	private activeAuthSelector: ExtensionSelectorComponent | undefined = undefined;
	private activeProviderAuthenticationController: AbortController | undefined = undefined;
	private activeProviderAuthenticationTimeout: ReturnType<typeof setTimeout> | undefined = undefined;
	private providerAuthenticationGeneration = 0;
	private activeStartupModelRefreshController: AbortController | undefined = undefined;
	private activeStartupModelRefreshTimeout: ReturnType<typeof setTimeout> | undefined = undefined;
	private startupModelRefreshGeneration = 0;
	private startupDiagnosticsGeneration = 0;
	private activeTmuxExtendedKeysProcess: ReturnType<typeof spawn> | undefined = undefined;
	private activeTmuxExtendedKeysTimeout: ReturnType<typeof setTimeout> | undefined = undefined;
	private activeTmuxExtendedKeysResolve: ((value: string | undefined) => void) | undefined = undefined;
	private activeTmuxExtendedKeysFormatProcess: ReturnType<typeof spawn> | undefined = undefined;
	private activeTmuxExtendedKeysFormatTimeout: ReturnType<typeof setTimeout> | undefined = undefined;
	private activeTmuxExtendedKeysFormatResolve: ((value: string | undefined) => void) | undefined = undefined;
	private suspendGeneration = 0;
	private activeSuspendGeneration = 0;
	private activeSuspendLifecycleGeneration = 0;
	private activeSuspendKeepAlive: ReturnType<typeof setInterval> | undefined = undefined;
	private activeModelLookupController: AbortController | undefined = undefined;
	private activeModelLookupTimeout: ReturnType<typeof setTimeout> | undefined = undefined;
	private modelCommandGeneration = 0;
	private modelLookupGeneration = 0;
	private modelLookupTimedOutGeneration = 0;
	private activeExtensionCustomCancel: (() => void) | undefined = undefined;
	private infoPanelCancel?: () => void;
	private extensionTerminalInputSubscriptions = new Set<{
		handler: (data: string) => { consume?: boolean; data?: string } | undefined;
		unsubscribe: () => void;
	}>();

	// Extension widgets (components rendered above/below the editor)
	private extensionWidgetsAbove = new Map<string, Component & { dispose?(): void }>();
	private extensionWidgetsBelow = new Map<string, Component & { dispose?(): void }>();
	private readonly workerDock: WorkerDock;
	private widgetContainerAbove!: Container;
	private widgetContainerBelow!: Container;

	// Custom footer from extension (undefined = use built-in footer)
	private customFooter: (Component & { dispose?(): void }) | undefined = undefined;

	// Header container that holds the built-in or custom header
	private headerContainer: Container;

	// Built-in header (logo + keybinding hints + changelog)
	private builtInHeader: Component | undefined = undefined;

	// Custom header from extension (undefined = use built-in header)
	private customHeader: (Component & { dispose?(): void }) | undefined = undefined;

	private options: InteractiveModeOptions;
	private readonly onRightClickPaste = (): void => {
		this.observeLifecyclePromise(this.handleRightClickPaste());
	};
	private static handleModelLookupTimeout(
		mode: InteractiveMode,
		controller: AbortController,
		generation: number,
	): void {
		if (mode.activeModelLookupController !== controller || mode.modelLookupGeneration !== generation) return;
		mode.modelLookupTimedOutGeneration = generation;
		mode.activeModelLookupTimeout = undefined;
		controller.abort();
	}
	private static handleStartupModelRefreshTimeout(
		mode: InteractiveMode,
		controller: AbortController,
		generation: number,
	): void {
		if (
			mode.activeStartupModelRefreshController !== controller ||
			mode.startupModelRefreshGeneration !== generation
		) {
			return;
		}
		mode.activeStartupModelRefreshTimeout = undefined;
		controller.abort();
	}
	private static handleProviderAuthenticationTimeout(
		mode: InteractiveMode,
		controller: AbortController,
		generation: number,
	): void {
		if (
			mode.activeProviderAuthenticationController !== controller ||
			mode.providerAuthenticationGeneration !== generation
		) {
			return;
		}
		mode.activeProviderAuthenticationTimeout = undefined;
		controller.abort();
	}
	private autoTrustOnReloadCwd: string | undefined;
	private themeController: InteractiveThemeController;

	// Convenience accessors
	private get session(): AgentSession {
		return this.runtimeHost.session;
	}
	private get agent() {
		return this.session.agent;
	}
	private get sessionManager() {
		return this.session.sessionManager;
	}
	private get settingsManager() {
		return this.session.settingsManager;
	}

	constructor(runtimeHost: AgentSessionRuntime, options: InteractiveModeOptions = {}) {
		this.runtimeHost = runtimeHost;
		this.options = { ...options };
		this.autoTrustOnReloadCwd = options.autoTrustOnReloadCwd;
		this.runtimeHost.setBeforeSessionInvalidate(() => {
			this.workerDock.clear();
			this.cancelActiveProviderAuthentication();
			this.cancelActiveLoginDialog();
			this.cancelAudioDraft();
			this.codePaintQueue?.retire();
			this.markdownLinks?.retire();
			this.clearCacheOverlapCursor();
			this.resetExtensionUI();
		});
		let draftSessionId = this.sessionManager.getSessionId();
		this.runtimeHost.setRebindSession(async () => {
			await this.closeCodePaintQueue();
			// Budget revisions belong to one AgentSession. A replacement starts at
			// zero; explicit configuration made by its factory stays pending (> 0).
			this.toolResultBudgetUiGeneration = 0;
			if (draftSessionId !== this.sessionManager.getSessionId()) { this.cancelAudioDraft(); this.clipboardAbort?.abort(); this.imageSubmissionRecovery = undefined; this.imageDraft.clear(); draftSessionId = this.sessionManager.getSessionId(); }
			const lifecycleGeneration = this.tuiLifecycleGeneration;
			await this.rebindCurrentSession({ renderBeforeBind: true }, lifecycleGeneration);
		});
		this.version = VERSION;
		this.renderer = createInteractiveTui({
			showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
			logDirectory: getAgentDir(),
			onRightClickPaste: this.onRightClickPaste,
		});
		this.renderer.setRenderInstrumentation(this.renderInstrumentation);
		this.ui = createInteractiveTuiReference(() => this.renderer);
		this.headerContainer = new Container();
		this.loadedResourcesContainer = new Container();
		this.chatContainer = new RetainedContainer({
			getContext: this.getTranscriptRenderContext,
			instrumentation: this.renderInstrumentation,
		});
		this.documentContainer = new ViewportContainer();
		this.documentContainer.addChild(this.headerContainer);
		this.documentContainer.addChild(this.loadedResourcesContainer);
		this.documentContainer.addChild(this.chatContainer);
		this.pendingMessagesContainer = new Container();
		this.statusContainer = new Container();
		this.widgetContainerAbove = new Container();
		this.workerDock = new WorkerDock(this.ui);
		this.widgetContainerBelow = new Container();
		this.keybindings = KeybindingsManager.create();
		setKeybindings(this.keybindings);
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor = new CustomEditor(this.ui, getEditorTheme(), this.keybindings, {
			paddingX: editorPaddingX,
			autocompleteMaxVisible,
		});
		this.editor = this.defaultEditor;
		this.editorContainer = new Container();
		this.editorContainer.addChild(this.editor as Component);
		this.footerDataProvider = new FooterDataProvider(this.sessionManager.getCwd());
		this.footer = new FooterComponent(this.session, this.footerDataProvider);
		this.footer.setAutoCompactEnabled(this.session.autoCompactionEnabled);
		this.footerContainer = new Container();
		this.footerContainer.addChild(this.footer);

		// Load hide thinking block setting
		this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
		this.outputPad = this.settingsManager.getOutputPad();

		// Register themes from resource loader and initialize
		setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
		this.themeController = new InteractiveThemeController(
			this.ui,
			this.settingsManager,
			(message) => this.showError(message),
			() => {
				this.invalidateCoveredThemeComponents();
				this.transcriptRenderContext.themeVersion++;
				this.updateEditorBorderColor();
			},
		);
	}

	private getAutocompleteSourceTag(sourceInfo?: SourceInfo): string | undefined {
		if (!sourceInfo) {
			return undefined;
		}

		const scopePrefix = sourceInfo.scope === "user" ? "u" : sourceInfo.scope === "project" ? "p" : "t";
		const source = sourceInfo.source.trim();

		if (source === "auto" || source === "local" || source === "cli") {
			return scopePrefix;
		}

		if (source.startsWith("npm:")) {
			return `${scopePrefix}:${source}`;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			const ref = gitSource.ref ? `@${gitSource.ref}` : "";
			return `${scopePrefix}:git:${gitSource.host}/${gitSource.path}${ref}`;
		}

		return scopePrefix;
	}

	private prefixAutocompleteDescription(description: string | undefined, sourceInfo?: SourceInfo): string | undefined {
		const sourceTag = this.getAutocompleteSourceTag(sourceInfo);
		if (!sourceTag) {
			return description;
		}
		return description ? `[${sourceTag}] ${description}` : `[${sourceTag}]`;
	}

	private getBuiltInCommandConflictDiagnostics(extensionRunner: ExtensionRunner): ResourceDiagnostic[] {
		const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));
		return extensionRunner
			.getRegisteredCommands()
			.filter((command) => builtinNames.has(command.name))
			.map((command) => ({
				type: "warning" as const,
				message:
					command.invocationName === command.name
						? `Extension command '/${command.name}' conflicts with built-in interactive command. Skipping in autocomplete.`
						: `Extension command '/${command.name}' conflicts with built-in interactive command. Available as '/${command.invocationName}'.`,
				path: command.sourceInfo.path,
			}));
	}

	private createBaseAutocompleteProvider(): AutocompleteProvider {
		// Define commands for autocomplete
		const slashCommands: SlashCommand[] = BUILTIN_SLASH_COMMANDS.map((command) => ({
			name: command.name,
			description: command.description,
			...(command.argumentHint && { argumentHint: command.argumentHint }),
			...(command.submitOnEnter === false && { submitOnEnter: false }),
		}));

		const modelCommand = slashCommands.find((command) => command.name === "model");
		if (modelCommand) {
			modelCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				const models =
					this.session.scopedModels.length > 0
						? this.session.scopedModels.map((s) => s.model)
						: this.session.modelRuntime.getAvailableSnapshot();

				if (models.length === 0) return null;

				// Create items with provider/id format
				const items = models.map((m) => ({
					id: m.id,
					provider: m.provider,
					name: m.name,
					label: `${m.provider}/${m.id}`,
				}));

				return createFuzzyAutocompleteItems(items, prefix, getModelSearchText, (item) => ({
					value: item.label,
					label: item.id,
					description: item.provider,
				}));
			};
		}

		let thinkingCommand: (typeof slashCommands)[number] | undefined;
		for (const command of slashCommands) {
			if (command.name !== "thinking") continue;
			thinkingCommand = command;
			break;
		}
		if (thinkingCommand) {
			thinkingCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
				createFuzzyAutocompleteItems(
					this.session.getAvailableThinkingLevels(),
					prefix,
					(level) => level,
					(level) => ({ value: level, label: level }),
				);
		}

		const loginCommand = slashCommands.find((command) => command.name === "login");
		if (loginCommand) {
			loginCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				const providers = getLoginProviderCompletionOptions(this.getLoginProviderOptions());
				return createFuzzyAutocompleteItems(providers, prefix, getLoginProviderSearchText, (provider) => ({
					value: provider.id,
					label: provider.id,
					description: formatLoginProviderCompletionDescription(provider),
				}));
			};
		}

		// Convert prompt templates to SlashCommand format for autocomplete
		const templateCommands: SlashCommand[] = this.session.promptTemplates.map((cmd) => ({
			name: cmd.name,
			description: this.prefixAutocompleteDescription(cmd.description, cmd.sourceInfo),
			...(cmd.argumentHint && { argumentHint: cmd.argumentHint }),
		}));

		// Convert extension commands to SlashCommand format
		const builtinCommandNames = new Set(slashCommands.map((c) => c.name));
		const extensionCommands: SlashCommand[] = this.session.extensionRunner
			.getRegisteredCommands()
			.filter((cmd) => !builtinCommandNames.has(cmd.name))
			.map((cmd) => ({
				name: cmd.invocationName,
				description: this.prefixAutocompleteDescription(cmd.description, cmd.sourceInfo),
				getArgumentCompletions: cmd.getArgumentCompletions,
			}));

		// Build skill commands from session.skills (if enabled)
		this.skillCommands.clear();
		const skillCommandList: SlashCommand[] = [];
		if (this.settingsManager.getEnableSkillCommands()) {
			for (const skill of this.session.resourceLoader.getSkills().skills) {
				const commandName = `skill:${skill.name}`;
				this.skillCommands.set(commandName, skill.filePath);
				skillCommandList.push({
					name: commandName,
					description: this.prefixAutocompleteDescription(skill.description, skill.sourceInfo),
				});
			}
		}

		return new CombinedAutocompleteProvider(
			[...slashCommands, ...templateCommands, ...extensionCommands, ...skillCommandList],
			this.sessionManager.getCwd(),
			this.fdPath,
		);
	}

	private setupAutocompleteProvider(): void {
		let provider = this.createBaseAutocompleteProvider();
		const triggerCharacters: string[] = [];
		for (const wrapProvider of this.autocompleteProviderWrappers) {
			provider = wrapProvider(provider);
			triggerCharacters.push(...(provider.triggerCharacters ?? []));
		}
		if (triggerCharacters.length > 0) {
			provider.triggerCharacters = [...new Set(triggerCharacters)];
		}

		this.autocompleteProvider = provider;
		this.defaultEditor.setAutocompleteProvider(provider);
		if (this.editor !== this.defaultEditor) {
			this.editor.setAutocompleteProvider?.(provider);
		}
	}

	private showStartupNoticesIfNeeded(): void {
		if (this.startupNoticesShown) {
			return;
		}
		this.startupNoticesShown = true;

		if (!this.changelogMarkdown) {
			return;
		}

		if (this.chatContainer.children.length > 0) {
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(new DynamicBorder());
		if (this.settingsManager.getCollapseChangelog()) {
			const versionMatch = CHANGELOG_VERSION_HEADING_PATTERN.exec(this.changelogMarkdown);
			const latestVersion = versionMatch ? versionMatch[1] : this.version;
			const condensedText = `Updated to v${latestVersion}. Use ${theme.bold("/changelog")} to view full changelog.`;
			this.chatContainer.addChild(new Text(condensedText, 1, 0));
		} else {
			this.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", "What's New")), 1, 0));
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(
				new Markdown(this.changelogMarkdown.trim(), 1, 0, this.getMarkdownThemeWithSettings()),
			);
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(new DynamicBorder());
	}

	private mountInteractiveTui(tui: TuiAltScreen, components: readonly Component[]): void {
		if (!this.fullscreenLayoutRoot) throw new Error("Fullscreen layout is not initialized");
		tui.setLayoutRoot(this.fullscreenLayoutRoot);
		for (const component of components) tui.addChild(component);
	}

	private async stopInteractiveTui(): Promise<void> {
		// Leaving the alternate screen restores the terminal as it was before startup.
		await this.ui.dispose({ preserveScreen: true });
	}

	private ownsInitialization(initializationGeneration: number, lifecycleGeneration: number): boolean {
		return (
			this.initializationGeneration === initializationGeneration &&
			this.tuiLifecycleGeneration === lifecycleGeneration &&
			this.stopCompleted !== true &&
			this.isShuttingDown !== true
		);
	}

	private invalidateInitialization(): void {
		this.initializationGeneration++;
		this.initializedGeneration = 0;
		this.releaseHighlightWait?.();
		this.releaseHighlightWait = undefined;
	}

	private ensureInitializationTools(): Promise<[string | undefined, string | undefined]> {
		return Promise.all([ensureTool("fd"), ensureTool("rg")]);
	}

	private loadInitializationHighlightLanguages(): Promise<void> {
		return loadAllHighlightLanguages();
	}

	private async finishInitializationHighlightLanguages(
		initializationGeneration: number,
		lifecycleGeneration: number,
	): Promise<void> {
		// Registration is process-wide. Detach this mode and its error observer on
		// shutdown even if more batches are needed by the next mode.
		const stopped = new Promise<void>(resolve => { this.releaseHighlightWait = resolve; });
		try {
			await Promise.race([this.loadInitializationHighlightLanguages(), stopped]);
		} catch (error) {
			if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return;
			throw error;
		} finally {
			if (this.initializationGeneration === initializationGeneration) this.releaseHighlightWait = undefined;
		}
		if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration) || !this.isInitialized) return;
		this.ui.invalidate();
		this.ui.requestRender();
	}

	async init(): Promise<boolean> {
		if (this.stopCompleted === true || this.isShuttingDown === true) return false;
		if (this.isInitialized) {
			return this.initializedGeneration !== 0 && this.initializedGeneration === this.initializationGeneration;
		}
		const initializationGeneration = ++this.initializationGeneration;
		const lifecycleGeneration = this.tuiLifecycleGeneration;

		this.registerSignalHandlers();

		// Load changelog (only show new entries, skip for resumed sessions)
		this.changelogMarkdown = this.getChangelogForDisplay();

		// Ensure fd and rg are available (downloads if missing, adds to PATH via getBinDir)
		// Both are needed: fd for autocomplete, rg for grep tool and bash commands
		let fdPath: string | undefined;
		try {
			[fdPath] = await this.ensureInitializationTools();
		} catch (error) {
			if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;
			throw error;
		}
		if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;
		this.fdPath = fdPath;

		if (this.session.scopedModels.length > 0 && (this.options.verbose || !this.settingsManager.getQuietStartup())) {
			const modelList = this.session.scopedModels
				.map((sm) => {
					const thinkingStr = sm.thinkingLevel ? `:${sm.thinkingLevel}` : "";
					return `${sm.model.id}${thinkingStr}`;
				})
				.join(", ");
			const cycleKeys = this.keybindings.getKeys("app.model.cycleForward");
			const cycleHint =
				cycleKeys.length > 0
					? theme.fg("muted", ` (${formatKeyText(cycleKeys.join("/"), { capitalize: true })} to cycle)`)
					: "";
			console.log(theme.fg("dim", `Model scope: ${modelList}${cycleHint}`));
		}

		this.renderWidgets(); // Initialize with default spacer
		this.transcriptScrollView = new TuiLayouts.ScrollView(this.documentContainer, {
			follow: "end",
			primary: true,
			overscroll: "chain",
			scrollbar: this.settingsManager.getFullscreenScrollbar(),
			scrollbarStyle: (text) => theme.bg("scrollbarThumb", text),
		});
		const dock = new TuiLayouts.VStack([
			{ component: this.pendingMessagesContainer, shrink: 1, minSize: 0 },
			{ component: this.statusContainer, shrink: 1, minSize: 0 },
			{ component: this.widgetContainerAbove, shrink: 1, minSize: 0 },
			{ component: this.workerDock, shrink: 1, minSize: 0 },
			{ component: this.fallbackAttachmentText, shrink: 1, minSize: 0 },
			{ component: this.editorContainer, shrink: 1, minSize: 3 },
			{ component: this.widgetContainerBelow, shrink: 1, minSize: 0 },
			{ component: this.footerContainer, shrink: 1, minSize: 1 },
		]);
		this.fullscreenLayoutRoot = new TuiLayouts.VStack([
			{ component: this.transcriptScrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
		]);
		this.mountInteractiveTui(this.renderer, [
			this.documentContainer,
			this.pendingMessagesContainer,
			this.statusContainer,
			this.widgetContainerAbove,
			this.workerDock,
			this.fallbackAttachmentText,
			this.editorContainer,
			this.widgetContainerBelow,
			this.footerContainer,
		]);
		this.ui.setFocus(this.editor);

		this.setupKeyHandlers();
		this.setupEditorSubmitHandler();

		// Start the UI before initializing extensions so session_start handlers can use interactive dialogs
		this.ui.start();
		this.isInitialized = true;
		this.programStatus?.report();

		try {
			await initializeTerminalImageTranscoder();
			if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;
			await this.themeController.applyFromSettings();
		} catch (error) {
			if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;
			throw error;
		}
		if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;

		// Add header with keybindings from config (unless silenced)
		if (this.options.verbose || !this.settingsManager.getQuietStartup()) {
			const logo = theme.bold(theme.fg("accent", APP_NAME)) + theme.fg("dim", ` v${this.version}`);

			// Build startup instructions using keybinding hint helpers
			const hint = (keybinding: AppKeybinding, description: string) => keyHint(keybinding, description);

			const expandedInstructions = [
				hint("app.interrupt", "to interrupt"),
				hint("app.clear", "to clear"),
				rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
				hint("app.exit", "to exit (empty)"),
				hint("app.suspend", "to suspend"),
				keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
				hint("app.thinking.cycle", "to cycle thinking level"),
				rawKeyHint(`${keyText("app.model.cycleForward")}/${keyText("app.model.cycleBackward")}`, "to cycle models"),
				hint("app.model.select", "to select model"),
				hint("app.tools.expand", "to expand tools"),
				hint("app.thinking.toggle", "to expand thinking"),
				hint("app.editor.external", "for external editor"),
				rawKeyHint("/", "for commands"),
				rawKeyHint("!", "to run bash"),
				rawKeyHint("!!", "to run bash (no context)"),
				hint("app.message.followUp", "to queue follow-up"),
				hint("app.message.dequeue", "to edit all queued messages"),
				hint("app.clipboard.pasteImage", "to paste image (with text fallback)"),
			].join("\n");
			const compactInstructions = [
				hint("app.interrupt", "interrupt"),
				rawKeyHint(`${keyText("app.clear")}/${keyText("app.exit")}`, "clear/exit"),
				rawKeyHint("/", "commands"),
				rawKeyHint("!", "bash"),
				hint("app.tools.expand", "more"),
			].join(theme.fg("muted", " · "));
			const compactOnboarding = theme.fg(
				"dim",
				`Press ${keyText("app.tools.expand")} to show full startup help and loaded resources.`,
			);
			const onboarding = theme.fg(
				"dim",
				`Super Pi can explain its own features and local docs. Ask it how to use or extend Super Pi.`,
			);
			this.builtInHeader = new ExpandableText(
				() => `${logo}\n${compactInstructions}\n${compactOnboarding}\n\n${onboarding}`,
				() => `${logo}\n${expandedInstructions}\n\n${onboarding}`,
				this.getStartupExpansionState(),
				1,
				0,
			);

			// Setup UI layout
			this.headerContainer.addChild(new Spacer(1));
			this.headerContainer.addChild(this.builtInHeader);
			this.headerContainer.addChild(new Spacer(1));
		} else {
			// Minimal header when silenced
			this.builtInHeader = new Text("", 0, 0);
			this.headerContainer.addChild(this.builtInHeader);
		}
		this.ui.requestRender();

		// A session_start dialog can remain visible while the theme file changes.
		if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;
		onThemeChange(this.handleThemeChange);

		// Initialize extensions first so resources are shown before messages
		try {
			await this.rebindCurrentSession({}, lifecycleGeneration);
		} catch (error) {
			if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;
			throw error;
		}
		if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;

		// Render initial messages AFTER showing loaded resources
		this.renderInitialMessages();

		// Set up git branch watcher (uses provider instead of footer)
		if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;
		this.footerDataProvider.onBranchChange(() => {
			this.ui.requestRender();
		});

		// Initialize available provider count for footer display
		try {
			await this.updateAvailableProviderCount();
		} catch (error) {
			if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;
			throw error;
		}
		if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;

		// Flush completed startup state before loading uncommon syntax grammars.
		this.ui.renderNow();
		if (!this.ownsInitialization(initializationGeneration, lifecycleGeneration)) return false;
		this.initializedGeneration = initializationGeneration;
		this.observeLifecyclePromise(
			this.finishInitializationHighlightLanguages(initializationGeneration, lifecycleGeneration),
		);
		return true;
	}

	/**
	 * Update terminal title with session name and cwd.
	 */
	private updateTerminalTitle(): void {
		const cwdBasename = path.basename(this.sessionManager.getCwd());
		const sessionName = this.sessionManager.getSessionName();
		if (sessionName) {
			this.ui.terminal.setTitle(`${APP_TITLE} - ${sessionName} - ${cwdBasename}`);
		} else {
			this.ui.terminal.setTitle(`${APP_TITLE} - ${cwdBasename}`);
		}
	}

	/**
	 * Run the interactive mode. This is the main entry point.
	 * Initializes the UI, shows warnings, processes initial messages, and starts the interactive loop.
	 */
	async run(): Promise<void> {
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		if (!(await this.init()) || !this.isRunLifecycleCurrent(lifecycleGeneration)) return;

		if (!process.env.SP_OFFLINE) {
			this.startStartupModelRefresh();
		}

		this.startStartupDiagnostics();

		// Show startup warnings
		const { migratedProviders, modelFallbackMessage, initialMessage, initialImages, initialMessages } = this.options;

		if (migratedProviders && migratedProviders.length > 0) {
			this.showWarning(`Migrated credentials to auth.json: ${migratedProviders.join(", ")}`);
		}

		const modelsJsonError = this.session.modelRuntime.getError();
		if (modelsJsonError) {
			this.showError(`models.json error: ${modelsJsonError}`);
		}

		if (modelFallbackMessage) {
			this.showWarning(modelFallbackMessage);
		}


		// Process initial messages
		if (initialMessage) {
			if (!this.isRunLifecycleCurrent(lifecycleGeneration)) return;
			try {
				await this.session.prompt(initialMessage, { images: initialImages });
			} catch (error: unknown) {
				if (!this.isRunLifecycleCurrent(lifecycleGeneration)) return;
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				this.showError(errorMessage);
			}
			if (!this.isRunLifecycleCurrent(lifecycleGeneration)) return;
		}

		if (initialMessages) {
			for (const message of initialMessages) {
				if (!this.isRunLifecycleCurrent(lifecycleGeneration)) return;
				try {
					await this.session.prompt(message);
				} catch (error: unknown) {
					if (!this.isRunLifecycleCurrent(lifecycleGeneration)) return;
					const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
					this.showError(errorMessage);
				}
				if (!this.isRunLifecycleCurrent(lifecycleGeneration)) return;
			}
		}

		// Main interactive loop
		while (this.isRunLifecycleCurrent(lifecycleGeneration)) {
			const userInput = await this.getUserInput();
			if (!this.isRunLifecycleCurrent(lifecycleGeneration)) return;
			try {
				await this.session.prompt(userInput);
			} catch (error: unknown) {
				if (!this.isRunLifecycleCurrent(lifecycleGeneration)) return;
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				this.showError(errorMessage);
			}
		}
	}

	private isRunLifecycleCurrent(lifecycleGeneration: number): boolean {
		return (
			this.tuiLifecycleGeneration === lifecycleGeneration &&
			this.isInitialized &&
			this.stopCompleted !== true &&
			this.isShuttingDown !== true
		);
	}

	private async checkForPackageUpdates(): Promise<string[]> {
		if (process.env.SP_OFFLINE) {
			return [];
		}

		try {
			const packageManager = new DefaultPackageManager({
				cwd: this.sessionManager.getCwd(),
				agentDir: getAgentDir(),
				settingsManager: this.settingsManager,
			});
			const updates = await packageManager.checkForAvailableUpdates();
			return updates.map((update) => update.displayName);
		} catch {
			return [];
		}
	}

	private startStartupDiagnostics(): void {
		this.cancelActiveStartupDiagnostics();
		const generation = ++this.startupDiagnosticsGeneration;
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		this.observeLifecyclePromise(this.finishStartupPackageCheck(generation, lifecycleGeneration));
		this.observeLifecyclePromise(this.finishStartupTmuxCheck(generation, lifecycleGeneration));
	}

	private async finishStartupPackageCheck(generation: number, lifecycleGeneration: number): Promise<void> {
		let updates: string[];
		try {
			updates = await this.checkForPackageUpdates();
		} catch (error) {
			if (
				this.startupDiagnosticsGeneration !== generation ||
				this.tuiLifecycleGeneration !== lifecycleGeneration
			) {
				return;
			}
			throw error;
		}
		if (
			this.startupDiagnosticsGeneration !== generation ||
			this.tuiLifecycleGeneration !== lifecycleGeneration
		) {
			return;
		}
		if (updates.length > 0) this.showPackageUpdateNotification(updates);
		// On Windows, npm can overwrite the shared console title while checking
		// extension package versions. Restore Super Pi's title after the startup check.
		if (process.platform === "win32" && this.isInitialized) this.updateTerminalTitle();
	}

	private async finishStartupTmuxCheck(generation: number, lifecycleGeneration: number): Promise<void> {
		let warning: string | undefined;
		try {
			warning = await this.checkTmuxKeyboardSetup(generation);
		} catch (error) {
			if (
				this.startupDiagnosticsGeneration !== generation ||
				this.tuiLifecycleGeneration !== lifecycleGeneration
			) {
				return;
			}
			throw error;
		}
		if (
			this.startupDiagnosticsGeneration !== generation ||
			this.tuiLifecycleGeneration !== lifecycleGeneration
		) {
			return;
		}
		if (warning) this.showWarning(warning);
	}

	private async checkTmuxKeyboardSetup(generation = this.startupDiagnosticsGeneration): Promise<string | undefined> {
		if (!process.env.TMUX) return undefined;

		const runTmuxShow = (option: string, slot: 1 | 2): Promise<string | undefined> => {
			return new Promise((resolve) => {
				const proc = spawn("tmux", ["show", "-gv", option], {
					stdio: ["ignore", "pipe", "ignore"],
				});
				if (slot === 1) {
					this.activeTmuxExtendedKeysProcess = proc;
					this.activeTmuxExtendedKeysResolve = resolve;
				} else {
					this.activeTmuxExtendedKeysFormatProcess = proc;
					this.activeTmuxExtendedKeysFormatResolve = resolve;
				}
				let stdout = "";
				const timer = setTimeout(() => {
					proc.kill();
					this.finishTmuxShow(slot, proc, generation, undefined);
				}, 2000);
				if (slot === 1) this.activeTmuxExtendedKeysTimeout = timer;
				else this.activeTmuxExtendedKeysFormatTimeout = timer;

				proc.stdout?.on("data", (data) => {
					stdout += data.toString();
				});
				proc.on("error", () => {
					this.finishTmuxShow(slot, proc, generation, undefined);
				});
				proc.on("close", (code) => {
					this.finishTmuxShow(slot, proc, generation, code === 0 ? stdout.trim() : undefined);
				});
			});
		};

		const [extendedKeys, extendedKeysFormat] = await Promise.all([
			runTmuxShow("extended-keys", 1),
			runTmuxShow("extended-keys-format", 2),
		]);

		// If we couldn't query tmux (timeout, sandbox, etc.), don't warn
		if (extendedKeys === undefined) return undefined;

		if (extendedKeys !== "on" && extendedKeys !== "always") {
			return "tmux extended-keys is off. Modified Enter keys may not work. Add `set -g extended-keys on` to ~/.tmux.conf and restart tmux.";
		}

		if (extendedKeysFormat === "xterm") {
			return "tmux extended-keys-format is xterm. Pi works best with csi-u. Add `set -g extended-keys-format csi-u` to ~/.tmux.conf and restart tmux.";
		}

		return undefined;
	}

	/**
	 * Get changelog entries to display on startup.
	 * Only shows new entries since last seen version, skips for resumed sessions.
	 */
	private getChangelogForDisplay(): string | undefined {
		// Skip changelog for resumed/continued sessions (already have messages)
		if (this.session.state.messages.length > 0) {
			return undefined;
		}

		const lastVersion = this.settingsManager.getLastChangelogVersion();
		const changelogPath = getChangelogPath();
		const entries = parseChangelog(changelogPath);

		if (!lastVersion) {
			// Fresh install - record the version, send telemetry, don't show changelog
			this.settingsManager.setLastChangelogVersion(VERSION);
			this.reportInstallTelemetry(VERSION);
			return undefined;
		}

		const newEntries = getNewEntries(entries, lastVersion);
		if (newEntries.length > 0) {
			this.settingsManager.setLastChangelogVersion(VERSION);
			this.reportInstallTelemetry(VERSION);
			return newEntries.map((e) => normalizeChangelogLinks(e.content, e)).join("\n\n");
		}

		return undefined;
	}

	private reportInstallTelemetry(version: string): void {
		if (process.env.SP_OFFLINE) {
			return;
		}

		if (!isInstallTelemetryEnabled(this.settingsManager)) {
			return;
		}

		void fetch(`https://pi.dev/api/report-install?version=${encodeURIComponent(version)}`, {
			headers: {
				"User-Agent": getPiUserAgent(version),
			},
			signal: AbortSignal.timeout(5000),
		})
			.then(() => undefined)
			.catch(() => undefined);
	}

	private transcriptMarkdownTheme?: MarkdownTheme;
	private markdownLinks?: MarkdownLinks;

	private bindMarkdownLinks(): void {
		this.markdownLinks?.retire();
		this.markdownLinks = new MarkdownLinks(this.sessionManager.getCwd(), this.chatContainer, this.ui);
		if (this.transcriptMarkdownTheme) this.transcriptMarkdownTheme.resolveLink = this.markdownLinks.resolve;
	}

	private getMarkdownThemeWithSettings(): MarkdownTheme {
		const markdown = this.transcriptMarkdownTheme ??= getMarkdownTheme();
		markdown.resolveLink = this.markdownLinks?.resolve;
		markdown.codeBlockIndent = this.settingsManager.getCodeBlockIndent();
		markdown.showLinkUrls = this.settingsManager.getShowLinkUrls();
		return markdown;
	}

	private applyShowLinkUrls(show: boolean): boolean {
		const previous = this.settingsManager.getShowLinkUrls();
		this.settingsManager.setShowLinkUrls(show);
		const current = this.settingsManager.getShowLinkUrls();
		if (current !== previous) {
			this.getMarkdownThemeWithSettings();
			this.transcriptRenderContext.settingsVersion++;
			this.chatContainer.invalidate();
			this.ui.requestRender();
		}
		return current;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	private formatDisplayPath(p: string): string {
		const home = os.homedir();
		let result = p;

		// Replace home directory with ~
		if (result.startsWith(home)) {
			result = `~${result.slice(home.length)}`;
		}

		return result;
	}

	private formatExtensionDisplayPath(path: string): string {
		let result = this.formatDisplayPath(path);
		result = result.replace(TYPESCRIPT_INDEX_SUFFIX_PATTERN, "").replace(JAVASCRIPT_INDEX_SUFFIX_PATTERN, "");
		return result;
	}

	private formatContextPath(p: string): string {
		const cwd = path.resolve(this.sessionManager.getCwd());
		const absolutePath = path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
		const relativePath = getCwdRelativePath(absolutePath, cwd);
		if (relativePath !== undefined) {
			return relativePath;
		}

		return this.formatDisplayPath(absolutePath);
	}

	private getStartupExpansionState(): boolean {
		return this.options.verbose || this.toolOutputExpanded;
	}

	/**
	 * Get a short path relative to the package root for display.
	 */
	private getShortPath(fullPath: string, sourceInfo?: SourceInfo): string {
		const normalizedFullPath = fullPath.replace(PATH_BACKSLASH_PATTERN, "/");
		const baseDir = sourceInfo?.baseDir;
		if (baseDir && this.isPackageSource(sourceInfo)) {
			const normalizedBaseDir = baseDir.replace(PATH_BACKSLASH_PATTERN, "/");
			const npmRootMatch = NPM_PACKAGE_ROOT_PATTERN.exec(normalizedBaseDir);
			// If fullPath is under the same node_modules root as baseDir, preserve that relative topology.
			if (npmRootMatch?.[1] && normalizedFullPath.startsWith(`${npmRootMatch[1]}/`)) {
				return path.posix.relative(normalizedBaseDir, normalizedFullPath);
			}

			const relativePath = path.relative(path.resolve(baseDir), path.resolve(fullPath));
			if (
				relativePath &&
				relativePath !== "." &&
				!relativePath.startsWith("..") &&
				!relativePath.startsWith(`..${path.sep}`) &&
				!path.isAbsolute(relativePath)
			) {
				return relativePath.replace(PATH_BACKSLASH_PATTERN, "/");
			}
		}

		const source = sourceInfo?.source ?? "";
		const npmMatch = NPM_PACKAGE_PATH_PATTERN.exec(normalizedFullPath);
		if (npmMatch && source.startsWith("npm:")) {
			return npmMatch[2];
		}

		const gitMatch = GIT_PACKAGE_PATH_PATTERN.exec(normalizedFullPath);
		if (gitMatch && source.startsWith("git:")) {
			return gitMatch[1];
		}

		return this.formatDisplayPath(fullPath);
	}

	private getCompactPathLabel(resourcePath: string, sourceInfo?: SourceInfo): string {
		const shortPath = this.getShortPath(resourcePath, sourceInfo);
		const normalizedPath = shortPath.replace(PATH_BACKSLASH_PATTERN, "/");
		const segments = normalizedPath.split("/").filter((segment) => segment.length > 0 && segment !== "~");
		if (segments.length > 0) {
			return segments[segments.length - 1]!;
		}
		return shortPath;
	}

	private getCompactPackageSourceLabel(sourceInfo?: SourceInfo): string {
		const source = sourceInfo?.source ?? "";
		if (source.startsWith("npm:")) {
			return source.slice("npm:".length) || source;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			return gitSource.path || source;
		}

		return source;
	}

	private getCompactExtensionLabel(resourcePath: string, sourceInfo?: SourceInfo): string {
		if (!this.isPackageSource(sourceInfo)) {
			return this.getCompactPathLabel(resourcePath, sourceInfo);
		}

		const sourceLabel = this.getCompactPackageSourceLabel(sourceInfo);
		if (!sourceLabel) {
			return this.getCompactPathLabel(resourcePath, sourceInfo);
		}

		const shortPath = this.getShortPath(resourcePath, sourceInfo).replace(PATH_BACKSLASH_PATTERN, "/");
		const packagePath = shortPath.startsWith("extensions/") ? shortPath.slice("extensions/".length) : shortPath;
		const parsedPath = path.posix.parse(packagePath);

		if (parsedPath.name === "index") {
			return !parsedPath.dir || parsedPath.dir === "." ? sourceLabel : `${sourceLabel}:${parsedPath.dir}`;
		}

		return `${sourceLabel}:${packagePath}`;
	}

	private getCompactDisplayPathSegments(resourcePath: string): string[] {
		return this.formatDisplayPath(resourcePath)
			.replace(PATH_BACKSLASH_PATTERN, "/")
			.split("/")
			.filter((segment) => segment.length > 0 && segment !== "~");
	}

	private getCompactNonPackageExtensionLabel(
		resourcePath: string,
		index: number,
		allPaths: Array<{ path: string; segments: string[] }>,
	): string {
		const segments = allPaths[index]?.segments;
		if (!segments || segments.length === 0) {
			return this.getCompactPathLabel(resourcePath);
		}

		for (let segmentCount = 1; segmentCount <= segments.length; segmentCount += 1) {
			const candidate = segments.slice(-segmentCount).join("/");
			const isUnique = allPaths.every((item, itemIndex) => {
				if (itemIndex === index) {
					return true;
				}
				return item.segments.slice(-segmentCount).join("/") !== candidate;
			});

			if (isUnique) {
				return candidate;
			}
		}

		return segments.join("/");
	}

	private getCompactExtensionLabels(extensions: Array<{ path: string; sourceInfo?: SourceInfo }>): string[] {
		const nonPackageExtensions = extensions
			.map((extension) => {
				const segments = this.getCompactDisplayPathSegments(extension.path);
				const lastSegment = segments[segments.length - 1];
				if (segments.length > 1 && (lastSegment === "index.ts" || lastSegment === "index.js")) {
					segments.pop();
				}
				return {
					path: extension.path,
					sourceInfo: extension.sourceInfo,
					segments,
				};
			})
			.filter((extension) => !this.isPackageSource(extension.sourceInfo));

		return extensions.map((extension) => {
			if (this.isPackageSource(extension.sourceInfo)) {
				return this.getCompactExtensionLabel(extension.path, extension.sourceInfo);
			}

			const nonPackageIndex = nonPackageExtensions.findIndex((item) => item.path === extension.path);
			if (nonPackageIndex === -1) {
				return this.getCompactPathLabel(extension.path, extension.sourceInfo);
			}

			return this.getCompactNonPackageExtensionLabel(extension.path, nonPackageIndex, nonPackageExtensions);
		});
	}

	private getDisplaySourceInfo(sourceInfo?: SourceInfo): {
		label: string;
		scopeLabel?: string;
		color: "accent" | "muted";
	} {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "local") {
			if (scope === "user") {
				return { label: "user", color: "muted" };
			}
			if (scope === "project") {
				return { label: "project", color: "muted" };
			}
			if (scope === "temporary") {
				return { label: "path", scopeLabel: "temp", color: "muted" };
			}
			return { label: "path", color: "muted" };
		}

		if (source === "cli") {
			return { label: "path", scopeLabel: scope === "temporary" ? "temp" : undefined, color: "muted" };
		}

		const scopeLabel =
			scope === "user" ? "user" : scope === "project" ? "project" : scope === "temporary" ? "temp" : undefined;
		return { label: source, scopeLabel, color: "accent" };
	}

	private getScopeGroup(sourceInfo?: SourceInfo): "user" | "project" | "path" {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "cli" || scope === "temporary") return "path";
		if (scope === "user") return "user";
		if (scope === "project") return "project";
		return "path";
	}

	private isPackageSource(sourceInfo?: SourceInfo): boolean {
		const source = sourceInfo?.source ?? "";
		return source.startsWith("npm:") || source.startsWith("git:");
	}

	private buildScopeGroups(items: Array<{ path: string; sourceInfo?: SourceInfo }>): Array<{
		scope: "user" | "project" | "path";
		paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
		packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
	}> {
		const groups: Record<
			"user" | "project" | "path",
			{
				scope: "user" | "project" | "path";
				paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
				packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
			}
		> = {
			user: { scope: "user", paths: [], packages: new Map() },
			project: { scope: "project", paths: [], packages: new Map() },
			path: { scope: "path", paths: [], packages: new Map() },
		};

		for (const item of items) {
			const groupKey = this.getScopeGroup(item.sourceInfo);
			const group = groups[groupKey];
			const source = item.sourceInfo?.source ?? "local";

			if (this.isPackageSource(item.sourceInfo)) {
				const list = group.packages.get(source) ?? [];
				list.push(item);
				group.packages.set(source, list);
			} else {
				group.paths.push(item);
			}
		}

		return [groups.project, groups.user, groups.path].filter(
			(group) => group.paths.length > 0 || group.packages.size > 0,
		);
	}

	private formatScopeGroups(
		groups: Array<{
			scope: "user" | "project" | "path";
			paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
			packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
		}>,
		options: {
			formatPath: (item: { path: string; sourceInfo?: SourceInfo }) => string;
			formatPackagePath: (item: { path: string; sourceInfo?: SourceInfo }, source: string) => string;
		},
	): string {
		const lines: string[] = [];

		for (const group of groups) {
			lines.push(`  ${theme.fg("accent", group.scope)}`);

			const sortedPaths = [...group.paths].sort((a, b) => a.path.localeCompare(b.path));
			for (const item of sortedPaths) {
				lines.push(theme.fg("dim", `    ${options.formatPath(item)}`));
			}

			const sortedPackages = Array.from(group.packages.entries()).sort(([a], [b]) => a.localeCompare(b));
			for (const [source, items] of sortedPackages) {
				lines.push(`    ${theme.fg("mdLink", source)}`);
				const sortedPackagePaths = [...items].sort((a, b) => a.path.localeCompare(b.path));
				for (const item of sortedPackagePaths) {
					lines.push(theme.fg("dim", `      ${options.formatPackagePath(item, source)}`));
				}
			}
		}

		return lines.join("\n");
	}

	private findSourceInfoForPath(p: string, sourceInfos: Map<string, SourceInfo>): SourceInfo | undefined {
		const exact = sourceInfos.get(p);
		if (exact) return exact;

		let current = p;
		while (current.includes("/")) {
			current = current.substring(0, current.lastIndexOf("/"));
			const parent = sourceInfos.get(current);
			if (parent) return parent;
		}

		return undefined;
	}

	private formatPathWithSource(p: string, sourceInfo?: SourceInfo): string {
		if (sourceInfo) {
			const shortPath = this.getShortPath(p, sourceInfo);
			const { label, scopeLabel } = this.getDisplaySourceInfo(sourceInfo);
			const labelText = scopeLabel ? `${label} (${scopeLabel})` : label;
			return `${labelText} ${shortPath}`;
		}
		return this.formatDisplayPath(p);
	}

	private formatDiagnostics(diagnostics: readonly ResourceDiagnostic[], sourceInfos: Map<string, SourceInfo>): string {
		const lines: string[] = [];

		// Group collision diagnostics by name
		const collisions = new Map<string, ResourceDiagnostic[]>();
		const otherDiagnostics: ResourceDiagnostic[] = [];

		for (const d of diagnostics) {
			if (d.type === "collision" && d.collision) {
				const list = collisions.get(d.collision.name) ?? [];
				list.push(d);
				collisions.set(d.collision.name, list);
			} else {
				otherDiagnostics.push(d);
			}
		}

		// Format collision diagnostics grouped by name
		for (const [name, collisionList] of collisions) {
			const first = collisionList[0]?.collision;
			if (!first) continue;
			lines.push(theme.fg("warning", `  "${name}" collision:`));
			lines.push(
				theme.fg(
					"dim",
					`    ${theme.fg("success", "✓")} ${this.formatPathWithSource(first.winnerPath, this.findSourceInfoForPath(first.winnerPath, sourceInfos))}`,
				),
			);
			for (const d of collisionList) {
				if (d.collision) {
					lines.push(
						theme.fg(
							"dim",
							`    ${theme.fg("warning", "✗")} ${this.formatPathWithSource(d.collision.loserPath, this.findSourceInfoForPath(d.collision.loserPath, sourceInfos))} (skipped)`,
						),
					);
				}
			}
		}

		for (const d of otherDiagnostics) {
			if (d.path) {
				const formattedPath = this.formatPathWithSource(d.path, this.findSourceInfoForPath(d.path, sourceInfos));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${formattedPath}`));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `    ${d.message}`));
			} else {
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${d.message}`));
			}
		}

		return lines.join("\n");
	}

	private showLoadedResources(options?: {
		extensions?: Array<{ path: string; sourceInfo?: SourceInfo }>;
		force?: boolean;
		showDiagnosticsWhenQuiet?: boolean;
	}): void {
		// Resource rendering is idempotent; chat clears no longer clear this separate container.
		this.loadedResourcesContainer.clear();

		const showListing = options?.force || this.options.verbose || !this.settingsManager.getQuietStartup();
		const showDiagnostics = showListing || options?.showDiagnosticsWhenQuiet === true;
		if (!showListing && !showDiagnostics) {
			return;
		}

		const sectionHeader = (name: string, color: ThemeColor = "mdHeading") => theme.fg(color, `[${name}]`);
		const formatCompactList = (items: string[], options?: { sort?: boolean }): string => {
			const labels = items.map((item) => item.trim()).filter((item) => item.length > 0);
			if (options?.sort !== false) {
				labels.sort((a, b) => a.localeCompare(b));
			}
			return theme.fg("dim", `  ${labels.join(", ")}`);
		};
		const addLoadedSection = (
			name: string,
			collapsedBody: string,
			expandedBody = collapsedBody,
			color: ThemeColor = "mdHeading",
		): void => {
			const section = new ExpandableText(
				() => `${sectionHeader(name, color)}\n${collapsedBody}`,
				() => `${sectionHeader(name, color)}\n${expandedBody}`,
				this.getStartupExpansionState(),
				0,
				0,
			);
			this.loadedResourcesContainer.addChild(section);
			this.loadedResourcesContainer.addChild(new Spacer(1));
		};

		const skillsResult = this.session.resourceLoader.getSkills();
		const promptsResult = this.session.resourceLoader.getPrompts();
		const themesResult = this.session.resourceLoader.getThemes();
		const extensions =
			options?.extensions ??
			this.session.resourceLoader
				.getExtensions()
				.extensions.filter((extension) => !extension.hidden)
				.map((extension) => ({
					path: extension.path,
					sourceInfo: extension.sourceInfo,
				}));
		const sourceInfos = new Map<string, SourceInfo>();
		for (const extension of extensions) {
			if (extension.sourceInfo) {
				sourceInfos.set(extension.path, extension.sourceInfo);
			}
		}
		for (const skill of skillsResult.skills) {
			if (skill.sourceInfo) {
				sourceInfos.set(skill.filePath, skill.sourceInfo);
			}
		}
		for (const prompt of promptsResult.prompts) {
			if (prompt.sourceInfo) {
				sourceInfos.set(prompt.filePath, prompt.sourceInfo);
			}
		}
		for (const loadedTheme of themesResult.themes) {
			if (loadedTheme.sourcePath && loadedTheme.sourceInfo) {
				sourceInfos.set(loadedTheme.sourcePath, loadedTheme.sourceInfo);
			}
		}

		if (showListing) {
			const systemPromptSource = this.session.resourceLoader.getSystemPromptSource();
			const contextFiles = [
				...(systemPromptSource ? [systemPromptSource] : []),
				...this.session.resourceLoader.getAppendSystemPromptSources(),
				...this.session.resourceLoader.getAgentsFiles().agentsFiles,
			];
			if (contextFiles.length > 0) {
				this.loadedResourcesContainer.addChild(new Spacer(1));
				const contextList = contextFiles
					.map((f) => theme.fg("dim", `  ${this.formatDisplayPath(f.path)}`))
					.join("\n");
				const contextCompactList = formatCompactList(
					contextFiles.map((contextFile) => this.formatContextPath(contextFile.path)),
					{ sort: false },
				);
				addLoadedSection("Context", contextCompactList, contextList);
			}

			const skills = skillsResult.skills;
			if (skills.length > 0) {
				const groups = this.buildScopeGroups(
					skills.map((skill) => ({ path: skill.filePath, sourceInfo: skill.sourceInfo })),
				);
				const skillList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				});
				const skillCompactList = formatCompactList(skills.map((skill) => skill.name));
				addLoadedSection("Skills", skillCompactList, skillList);
			}

			const templates = this.session.promptTemplates;
			if (templates.length > 0) {
				const groups = this.buildScopeGroups(
					templates.map((template) => ({ path: template.filePath, sourceInfo: template.sourceInfo })),
				);
				const templateByPath = new Map(templates.map((t) => [t.filePath, t]));
				const templateList = this.formatScopeGroups(groups, {
					formatPath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
					formatPackagePath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
				});
				const promptCompactList = formatCompactList(templates.map((template) => `/${template.name}`));
				addLoadedSection("Prompts", promptCompactList, templateList);
			}

			if (extensions.length > 0) {
				const groups = this.buildScopeGroups(extensions);
				const extList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatExtensionDisplayPath(item.path),
					formatPackagePath: (item) =>
						this.formatExtensionDisplayPath(this.getShortPath(item.path, item.sourceInfo)),
				});
				const extensionCompactList = formatCompactList(this.getCompactExtensionLabels(extensions));
				addLoadedSection("Extensions", extensionCompactList, extList, "mdHeading");
			}

			// Show loaded themes (excluding built-in)
			const loadedThemes = themesResult.themes;
			const customThemes = loadedThemes.filter((t) => t.sourcePath);
			if (customThemes.length > 0) {
				const groups = this.buildScopeGroups(
					customThemes.map((loadedTheme) => ({
						path: loadedTheme.sourcePath!,
						sourceInfo: loadedTheme.sourceInfo,
					})),
				);
				const themeList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				});
				const themeCompactList = formatCompactList(
					customThemes.map(
						(loadedTheme) =>
							loadedTheme.name ?? this.getCompactPathLabel(loadedTheme.sourcePath!, loadedTheme.sourceInfo),
					),
				);
				addLoadedSection("Themes", themeCompactList, themeList);
			}
		}

		if (showDiagnostics) {
			if (this.keybindings.loadWarning) {
				this.loadedResourcesContainer.addChild(new Text(theme.fg("warning", this.keybindings.loadWarning), 0, 0));
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}
			const skillDiagnostics = skillsResult.diagnostics;
			if (skillDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(skillDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new Text(`${theme.fg("warning", "[Skill conflicts]")}\n${warningLines}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}

			const promptDiagnostics = promptsResult.diagnostics;
			if (promptDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(promptDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new Text(`${theme.fg("warning", "[Prompt conflicts]")}\n${warningLines}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}

			const extensionDiagnostics: ResourceDiagnostic[] = [];
			const extensionErrors = this.session.resourceLoader.getExtensions().errors;
			if (extensionErrors.length > 0) {
				for (const error of extensionErrors) {
					extensionDiagnostics.push({ type: "error", message: error.error, path: error.path });
				}
			}

			const commandDiagnostics = this.session.extensionRunner.getCommandDiagnostics();
			extensionDiagnostics.push(...commandDiagnostics);
			extensionDiagnostics.push(...this.getBuiltInCommandConflictDiagnostics(this.session.extensionRunner));

			const shortcutDiagnostics = this.session.extensionRunner.getShortcutDiagnostics();
			extensionDiagnostics.push(...shortcutDiagnostics);

			if (extensionDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(extensionDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new Text(`${theme.fg("warning", "[Extension issues]")}\n${warningLines}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}

			const themeDiagnostics = themesResult.diagnostics;
			if (themeDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(themeDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new Text(`${theme.fg("warning", "[Theme conflicts]")}\n${warningLines}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}
		}
	}

	/**
	 * Initialize the extension system with TUI-based UI context.
	 */
	private async bindCurrentSessionExtensions(lifecycleGeneration?: number): Promise<void> {
		const extensionUiGeneration = ++this.extensionUiGeneration;
		const uiContext = this.createExtensionUIContext(extensionUiGeneration);
		const permissionMode = this.session.settingsManager.getPermissionMode();
		if (permissionMode) this.setExtensionStatus("permissions", PERMISSION_MODE_LABELS[permissionMode]);
		await this.session.bindExtensions({
			uiContext,
			mode: "tui",
			abortHandler: () => {
				this.restoreQueuedMessagesToEditor({ abort: true });
			},
			commandContextActions: {
				waitForIdle: () => this.session.waitForIdle(),
				newSession: async (options) => {
					const lifecycleGeneration = this.tuiLifecycleGeneration;
					this.clearStatusIndicator();
					try {
						const result = await this.runtimeHost.newSession(options);
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return { cancelled: true };
						return result;
					} catch (error: unknown) {
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return { cancelled: true };
						return this.handleFatalRuntimeError("Failed to create session", error);
					}
				},
				fork: async (entryId, options) => {
					const lifecycleGeneration = this.tuiLifecycleGeneration;
					try {
						const result = await this.runtimeHost.fork(entryId, options);
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return { cancelled: true };
						if (!result.cancelled) {
							this.editor.setText(result.selectedText ?? "");
							this.showStatus("Forked to new session");
						}
						return { cancelled: result.cancelled };
					} catch (error: unknown) {
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return { cancelled: true };
						return this.handleFatalRuntimeError("Failed to fork session", error);
					}
				},
				navigateTree: async (targetId, options) => {
					const lifecycleGeneration = this.tuiLifecycleGeneration;
					const result = await this.session.navigateTree(targetId, {
						summarize: options?.summarize,
						customInstructions: options?.customInstructions,
						replaceInstructions: options?.replaceInstructions,
						label: options?.label,
					});
					if (this.tuiLifecycleGeneration !== lifecycleGeneration) return { cancelled: true };
					if (result.cancelled) {
						return { cancelled: true };
					}

					this.chatContainer.clear();
					this.renderInitialMessages();
					if (result.editorText && !this.editor.getText().trim()) {
						this.editor.setText(result.editorText);
					}
					this.showStatus("Navigated to selected point");
					await this.flushCompactionQueue({ willRetry: false });
					return { cancelled: false };
				},
				switchSession: async (sessionPath, options) => {
					return this.handleResumeSession(sessionPath, options);
				},
				reload: async () => {
					await this.handleReloadCommand();
				},
			},
			shutdownHandler: () => {
				this.requestExtensionShutdown();
			},
			onError: (error) => {
				if (this.extensionUiGeneration !== extensionUiGeneration) return;
				this.showExtensionError(error.extensionPath, error.error, error.stack, error.toolCallId);
			},
		});
		if (lifecycleGeneration !== undefined && this.tuiLifecycleGeneration !== lifecycleGeneration) return;

		setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
		this.setupAutocompleteProvider();
		this.bindWorkerDock();

		const extensionRunner = this.session.extensionRunner;
		this.setupExtensionShortcuts(extensionRunner);
		this.showLoadedResources({ force: false, showDiagnosticsWhenQuiet: true });
		this.showStartupNoticesIfNeeded();
	}

	private applyFullscreenScrollbarSetting(): void {
		this.transcriptScrollView?.setScrollbar(this.settingsManager.getFullscreenScrollbar());
	}

	private applyRuntimeSettings(): void {
		this.expandSwarmThinking = false;
		this.clearCacheOverlapCursor();
		configureHttpDispatcher(this.settingsManager.getHttpIdleTimeoutMs());
		this.applyFullscreenScrollbarSetting();
		this.footer.setSession(this.session);
		this.footer.setAutoCompactEnabled(this.session.autoCompactionEnabled);
		this.footerDataProvider.setCwd(this.sessionManager.getCwd());
		this.bindMarkdownLinks();
		this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
		this.outputPad = this.settingsManager.getOutputPad();
		this.ui.setShowHardwareCursor(this.settingsManager.getShowHardwareCursor());
		if (!this.activeStatusIndicator) this.statusContainer.clear();
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor.setPaddingX(editorPaddingX);
		this.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
		if (this.editor !== this.defaultEditor) {
			this.editor.setPaddingX?.(editorPaddingX);
			this.editor.setAutocompleteMaxVisible?.(autocompleteMaxVisible);
		}
	}

	private async rebindCurrentSession(
		options: { renderBeforeBind?: boolean } = {},
		lifecycleGeneration = this.tuiLifecycleGeneration,
	): Promise<void> {
		const session = this.session;
		if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;

		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.programStatus?.reset();
		this.applyRuntimeSettings();

		if (options.renderBeforeBind) {
			this.renderCurrentSessionState();
			this.subscribeToAgent();
		}

		await this.bindCurrentSessionExtensions(lifecycleGeneration);

		if (this.session !== session || this.tuiLifecycleGeneration !== lifecycleGeneration) {
			return;
		}

		if (!options.renderBeforeBind) {
			this.subscribeToAgent();
		}

		await this.updateAvailableProviderCount();
		if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
		this.updateEditorBorderColor();
		this.updateTerminalTitle();
	}

	private async handleFatalRuntimeError(prefix: string, error: unknown): Promise<never> {
		const message = error instanceof Error ? error.message : String(error);
		this.showError(`${prefix}: ${message}`);
		stopThemeWatcher();
		await this.stop();
		// The transcript left with the alternate screen; keep the error visible in the shell.
		try {
			process.stderr.write(`${prefix}: ${message}
`);
		} catch {
			// stderr may already be closed.
		}
		process.exit(1);
	}

	private renderCurrentSessionState(): void {
		this.retryCandidate = undefined;
		this.loadedResourcesContainer.clear();
		this.chatContainer.clear();
		this.nextTranscriptItemNumber = 0;
		this.pendingMessagesContainer.clear();
		this.compactionQueuedMessages = [];
		this.streamingComponent = undefined;
		this.streamingMessage = undefined;
		this.streamingItem = undefined;
		this.streamingItemId = undefined;
		this.streamingItemVersion = 0;
		this.pendingTools.clear();
		this.deferredControls = undefined;
		this.renderInitialMessages();
	}

	/**
	 * Resolve presentation independently of tool execution registration.
	 */
	private getResolvedToolRenderers(toolName: string) {
		return this.session.getToolRenderers(toolName);
	}

	private getMarkdownTransformers(): MarkdownTransformer[] {
		return [this.mermaidMarkdownTransformer, ...this.session.extensionRunner.getMarkdownTransformers()];
	}

	/**
	 * Set up keyboard shortcuts registered by extensions.
	 */
	private setupExtensionShortcuts(extensionRunner: ExtensionRunner): void {
		this.defaultEditor.onExtensionShortcut = undefined;
		this.keybindings.setViewportShortcutOverrides();
		const shortcuts = extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig());
		this.keybindings.setViewportShortcutOverrides(shortcuts.keys());
		if (shortcuts.size === 0) return;

		// Create a context for shortcut handlers
		const createContext = (): ExtensionContext => ({
			ui: this.createExtensionUIContext(),
			mode: "tui",
			hasUI: true,
			cwd: this.sessionManager.getCwd(),
			sessionManager: this.sessionManager,
			modelRegistry: extensionRunner.getModelRegistry(),
			model: this.session.model,
			scopedModels: this.session.scopedModels,
			thinkingLevel: this.session.thinkingLevel,
			isIdle: () => !this.session.isStreaming,
			isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
			signal: this.session.agent.signal,
			abort: () => {
				this.restoreQueuedMessagesToEditor({ abort: true });
			},
			hasPendingMessages: () => this.session.pendingMessageCount > 0,
			getActiveTools: () => this.session.getActiveToolNames(),
			shutdown: () => {
				this.requestExtensionShutdown();
			},
			getContextUsage: () => this.session.getContextUsage(),
			compact: (options) => {
				void (async () => {
					try {
						const result = await this.session.compact(options?.customInstructions);
						options?.onComplete?.(result);
					} catch (error) {
						const err = error instanceof Error ? error : new Error(String(error));
						options?.onError?.(err);
					}
				})();
			},
			getSystemPrompt: () => this.session.systemPrompt,
		});

		// Set up the extension shortcut handler on the default editor
		this.defaultEditor.onExtensionShortcut = (data: string) => {
			for (const [shortcutStr, shortcut] of shortcuts) {
				// Cast to KeyId - extension shortcuts use the same format
				if (matchesKey(data, shortcutStr as KeyId)) {
					// Run handler async, don't block input
					Promise.resolve(shortcut.handler(createContext())).catch((err) => {
						this.showError(`Shortcut handler error: ${err instanceof Error ? err.message : String(err)}`);
					});
					return true;
				}
			}
			return false;
		};
	}

	/**
	 * Set extension status text in the footer.
	 */
	private setExtensionStatus(key: string, text: string | undefined): void {
		this.footerDataProvider.setExtensionStatus(key, text);
		this.ui.requestRender();
	}

	private showStatusIndicator(indicator: StatusIndicator): void {
		this.activeStatusIndicator?.dispose();
		this.activeStatusIndicator = indicator;
		this.statusContainer.clear();
		this.statusContainer.addChild(indicator);
	}

	private clearStatusIndicator(kind?: StatusIndicator["kind"]): void {
		if (kind && this.activeStatusIndicator?.kind !== kind) {
			return;
		}
		this.activeStatusIndicator?.dispose();
		this.activeStatusIndicator = undefined;
		this.statusContainer.clear();
	}

	private setWorkingVisible(visible: boolean): void {
		this.workingVisible = visible;
		if (!visible) {
			this.clearStatusIndicator("working");
			this.ui.requestRender();
			return;
		}
		if (this.session.isStreaming && this.activeStatusIndicator?.kind !== "working") {
			this.showStatusIndicator(
				new WorkingStatusIndicator(
					this.ui,
					this.workingMessage ?? this.defaultWorkingMessage,
					this.workingIndicatorOptions,
				),
			);
		}
		this.ui.requestRender();
	}

	private setWorkingIndicator(options?: WorkingIndicatorOptions): void {
		this.workingIndicatorOptions = options;
		if (this.activeStatusIndicator?.kind === "working") {
			this.activeStatusIndicator.setIndicator(options);
		}
		this.ui.requestRender();
	}

	private setHiddenThinkingLabel(label?: string): void {
		this.hiddenThinkingLabel = label ?? this.defaultHiddenThinkingLabel;
		for (const child of this.chatContainer.children) {
			if (child instanceof AssistantMessageComponent) {
				child.setHiddenThinkingLabel(this.hiddenThinkingLabel);
			}
		}
		this.chatContainer.invalidateViewportHeights();
		this.transcriptRenderContext.settingsVersion++;
		if (this.streamingComponent) {
			this.streamingComponent.setHiddenThinkingLabel(this.hiddenThinkingLabel);
		}
		this.ui.requestRender();
	}

	/**
	 * Set an extension widget (string array or custom component).
	 */
	private setExtensionWidget(
		key: string,
		content: string[] | ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined,
		options?: ExtensionWidgetOptions,
	): void {
		const placement = options?.placement ?? "aboveEditor";
		const removeExisting = (map: Map<string, Component & { dispose?(): void }>) => {
			const existing = map.get(key);
			if (existing?.dispose) existing.dispose();
			map.delete(key);
		};

		removeExisting(this.extensionWidgetsAbove);
		removeExisting(this.extensionWidgetsBelow);

		if (content === undefined) {
			this.renderWidgets();
			return;
		}

		let component: Component & { dispose?(): void };

		if (Array.isArray(content)) {
			// Wrap string array in a Container with Text components
			const container = new Container();
			for (const line of content.slice(0, InteractiveMode.MAX_WIDGET_LINES)) {
				container.addChild(new Text(line, 1, 0));
			}
			if (content.length > InteractiveMode.MAX_WIDGET_LINES) {
				container.addChild(new Text(theme.fg("muted", "... (widget truncated)"), 1, 0));
			}
			component = container;
		} else {
			// Factory function - create component
			component = content(this.ui, theme);
		}

		const targetMap = placement === "belowEditor" ? this.extensionWidgetsBelow : this.extensionWidgetsAbove;
		targetMap.set(key, component);
		this.renderWidgets();
	}

	private clearExtensionWidgets(): void {
		for (const widget of this.extensionWidgetsAbove.values()) {
			widget.dispose?.();
		}
		for (const widget of this.extensionWidgetsBelow.values()) {
			widget.dispose?.();
		}
		this.extensionWidgetsAbove.clear();
		this.extensionWidgetsBelow.clear();
		this.renderWidgets();
	}

	private resetExtensionUI(): void {
		if (this.extensionSelector) {
			this.hideExtensionSelector();
		}
		if (this.extensionInput) {
			this.hideExtensionInput();
		}
		if (this.extensionEditor) {
			this.hideExtensionEditor();
		}
		this.ui.hideOverlay();
		this.clearExtensionTerminalInputListeners();
		this.setExtensionFooter(undefined);
		this.setExtensionHeader(undefined);
		this.clearExtensionWidgets();
		this.footerDataProvider.clearExtensionStatuses();
		this.footer.invalidate();
		this.autocompleteProviderWrappers = [];
		this.setCustomEditorComponent(undefined);
		this.setupAutocompleteProvider();
		this.defaultEditor.onExtensionShortcut = undefined;
		this.keybindings.setViewportShortcutOverrides();
		this.updateTerminalTitle();
		this.workingMessage = undefined;
		this.workingVisible = true;
		this.setWorkingIndicator();
		if (this.activeStatusIndicator?.kind === "working") {
			this.activeStatusIndicator.setMessage(
				`${this.defaultWorkingMessage} (${keyText("app.interrupt")} to interrupt)`,
			);
		}
		this.setHiddenThinkingLabel();
	}

	// Maximum total widget lines to prevent viewport overflow
	private static readonly MAX_WIDGET_LINES = 10;

	/**
	 * Render all extension widgets to the widget container.
	 */
	private renderWidgets(): void {
		if (!this.widgetContainerAbove || !this.widgetContainerBelow) return;
		this.renderWidgetContainer(this.widgetContainerAbove, this.extensionWidgetsAbove);
		this.renderWidgetContainer(this.widgetContainerBelow, this.extensionWidgetsBelow);
		this.ui.requestRender();
	}

	private renderWidgetContainer(
		container: Container,
		widgets: Map<string, Component & { dispose?(): void }>,
	): void {
		container.clear();
		for (const component of widgets.values()) {
			container.addChild(component);
		}
	}

	/**
	 * Set a custom footer component, or restore the built-in footer.
	 */
	private setExtensionFooter(
		factory:
			| ((tui: TUI, thm: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose?(): void })
			| undefined,
	): void {
		// Dispose existing custom footer
		if (this.customFooter?.dispose) {
			this.customFooter.dispose();
		}

		this.footerContainer.clear();
		if (factory) {
			// Create and add custom footer, passing the data provider
			this.customFooter = factory(this.ui, theme, this.footerDataProvider);
			this.footerContainer.addChild(this.customFooter);
		} else {
			// Restore built-in footer
			this.customFooter = undefined;
			this.footerContainer.addChild(this.footer);
		}

		this.ui.requestRender();
	}

	/**
	 * Set a custom header component, or restore the built-in header.
	 */
	private setExtensionHeader(factory: ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined): void {
		// Header may not be initialized yet if called during early initialization
		if (!this.builtInHeader) {
			return;
		}

		// Dispose existing custom header
		if (this.customHeader?.dispose) {
			this.customHeader.dispose();
		}

		// Find the index of the current header in the header container
		const currentHeader = this.customHeader || this.builtInHeader;
		const index = this.headerContainer.children.indexOf(currentHeader);

		if (factory) {
			// Create and add custom header
			this.customHeader = factory(this.ui, theme);
			if (isExpandable(this.customHeader)) {
				this.customHeader.setExpanded(this.toolOutputExpanded);
			}
			if (index !== -1) {
				this.headerContainer.children[index] = this.customHeader;
			} else {
				// If not found (e.g. builtInHeader was never added), add at the top
				this.headerContainer.children.unshift(this.customHeader);
			}
		} else {
			// Restore built-in header
			this.customHeader = undefined;
			if (isExpandable(this.builtInHeader)) {
				this.builtInHeader.setExpanded(this.toolOutputExpanded);
			}
			if (index !== -1) {
				this.headerContainer.children[index] = this.builtInHeader;
			}
		}

		this.ui.requestRender();
	}

	private addExtensionTerminalInputListener(
		handler: (data: string) => { consume?: boolean; data?: string } | undefined,
	): () => void {
		const subscription = { handler, unsubscribe: this.ui.addInputListener(handler) };
		this.extensionTerminalInputSubscriptions.add(subscription);
		return () => {
			subscription.unsubscribe();
			this.extensionTerminalInputSubscriptions.delete(subscription);
		};
	}

	private rebindExtensionTerminalInputListeners(): void {
		for (const subscription of this.extensionTerminalInputSubscriptions) {
			subscription.unsubscribe();
			subscription.unsubscribe = this.ui.addInputListener(subscription.handler);
		}
	}

	private clearExtensionTerminalInputListeners(): void {
		for (const subscription of this.extensionTerminalInputSubscriptions) subscription.unsubscribe();
		this.extensionTerminalInputSubscriptions.clear();
	}

	/**
	 * Create the ExtensionUIContext for extensions.
	 */
	private createProjectTrustContext(cwd: string): ProjectTrustContext {
		const ui = this.createExtensionUIContext();
		return {
			cwd,
			mode: "tui",
			hasUI: true,
			ui: {
				select: ui.select,
				confirm: ui.confirm,
				input: ui.input,
				notify: ui.notify,
			},
		};
	}

	private async showPermissionsSelector(): Promise<void> {
		const session = this.session, generation = this.tuiLifecycleGeneration;
		const current = session.settingsManager.getPermissionMode();
		const modes = PERMISSION_MODES;
		const choices = modes.map((mode, index) => `${index + 1} · ${PERMISSION_MODE_LABELS[mode]}${mode === current ? "（当前）" : ""}`);
		const ui = this.createExtensionUIContext();
		const selected = await ui.select("选择当前 Session 权限", choices);
		if (!selected || this.session !== session || this.tuiLifecycleGeneration !== generation) return;
		const mode = modes[choices.indexOf(selected)];
		if (!mode) return;
		if (mode === "host-restricted" && !await ui.confirm("切换到宿主机受限", "此模式退出沙箱隔离，工具在本机执行。工作区内的文件操作和只读命令直接执行；其余命令、MCP 调用和工作区外的读写会先询问。是否切换？", { defaultNo: true })) return;
		if (mode === "host-auto" && !await ui.confirm("切换到宿主机受限 · Auto 审查", "工具在本机执行。工作区内普通读取、查询和常规构建/测试直接执行；文件变更、已识别的危险操作和主模型标记的风险交给当前会话模型审查。批准后执行，拒绝后告知原因。每次审查会产生模型费用；显式 ask 规则、普通工作区外读取及工作区外删除/移动仍由你确认。连续拒绝 3 次或最近 50 次中拒绝 10 次后改为询问你；人工审批持续等待你的答复，审查结果不保存为规则。是否切换？", { defaultNo: true })) return;
		if (mode === "host-write" && !await ui.confirm("切换到宿主机完全权限", "此模式退出沙箱隔离。Bash 和 PowerShell 默认直接执行，删除敏感文件或修改工作区外文件也不会自动询问。显式权限规则仍生效。是否切换？", { defaultNo: true })) return;
		if (this.session !== session || this.tuiLifecycleGeneration !== generation) return;
		try {
			const result = await this.runtimeHost.setPermissionMode(mode);
			if (!result.cancelled) this.showExtensionNotify(`当前权限：${PERMISSION_MODE_LABELS[mode]}`, "info");
		} catch (error) {
			this.setExtensionStatus("permissions", "权限切换未完成 · 执行已停止");
			this.showError(`权限切换失败：${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private async showProjectPermissionRules(): Promise<void> {
		try {
			const described = await this.session.getProjectPermissionRules();
			if (!described) { this.showExtensionNotify("当前会话没有原生权限策略，项目规则不生效。", "info"); return; }
			const lines = [`本项目权限规则：${described.file}`, `项目：${described.project}`];
			if (described.error) lines.push(`文件无法解析，继续使用上一版：${described.error}`);
			if (!described.rules.length) lines.push("（暂无规则）");
			for (const rule of described.rules) lines.push(`${rule.decision} · ${rule.tool}${rule.command === undefined ? "" : " · " + rule.command}`);
			lines.push('可以直接编辑这个文件，保存后下一次授权生效。示例：{"version": 1, "rules": [{"tool": "bash", "decision": "allow", "command": "npm test *"}]}');
			this.showExtensionNotify(lines.join("\n"), "info");
		} catch (error) { this.showExtensionNotify(error instanceof Error ? error.message : String(error), "error"); }
	}

	/** `/permissions auto`: like Codex `/approve`, one reviewed retry of a recent Auto denial. */
	private async showAutoReviewDenials(): Promise<void> {
		const session = this.session, generation = this.tuiLifecycleGeneration;
		try {
			const records = session.getAutoReviewDenials();
			if (!records.length) { this.showExtensionNotify("当前没有被 Auto 审查拒绝的操作。", "info"); return; }
			const choices: string[] = [];
			for (let index = records.length - 1; index >= 0; index--) {
				// The request is "tool (env)", "cwd: …", then the shell command or the pretty-printed arguments.
				const record = records[index]!, body = record.request.split("\n").slice(2);
				const command = body.find((line) => line.startsWith("command: "));
				const detail = (command?.slice(9) ?? body.join(" ")).replace(WHITESPACE_RUN_PATTERN, " ").trim();
				choices.push(`${choices.length + 1} · ${record.tool} · ${detail.slice(0, 100)} · ${record.reason.slice(0, 60)}`);
			}
			const ui = this.createExtensionUIContext();
			const selected = await ui.select("允许重试最近被 Auto 拒绝的操作", choices, { kind: "permission",
				details: "选中的操作下次以完全相同的形式发起时，会再审查一次，并告知审查模型你已允许重试；只生效一次。模型需要重新发起这次调用。" });
			if (!selected || this.session !== session || this.tuiLifecycleGeneration !== generation) return;
			const record = records[records.length - 1 - choices.indexOf(selected)];
			if (!record) return;
			const action = await ui.select("允许重试这次操作？", ["返回", "允许重试一次"], { kind: "permission",
				details: `${record.request}\nAuto 拒绝原因：${record.reason || "未说明"}` });
			if (action !== "允许重试一次" || this.session !== session || this.tuiLifecycleGeneration !== generation) return;
			const allowed = session.allowAutoReviewRetry(record.key);
			this.showExtensionNotify(allowed ? "已允许重试一次；可以让模型重新执行这次操作。" : "这条记录已不存在。", "info");
		} catch (error) { this.showExtensionNotify(error instanceof Error ? error.message : String(error), "error"); }
	}

	private async showPermissionRefusals(): Promise<void> {
		const session = this.session, generation = this.tuiLifecycleGeneration;
		try {
			const records = session.getPermissionRefusals();
			if (!records.length) { this.showExtensionNotify("当前会话没有原生权限拒绝记录。", "info"); return; }
			const choices: string[] = [];
			for (let index = 0; index < records.length; index++) {
				const record = records[index]!;
				choices.push(`${index + 1} · ${record.source === "legacy" ? "历史来源不明" : "明确拒绝"} · ${record.summary.split("\n", 1)[0]!.slice(0, 120)} · ${record.key.slice(0, 12)}`);
			}
			const ui = this.createExtensionUIContext();
			const selected = await ui.select("查看或撤销历史拒绝", choices, { kind: "permission",
				details: "旧记录不区分明确拒绝、Esc 或超时，不会自动清空。\n撤销只解除选中的请求记录，之后仍按当前规则询问或拒绝。批量请求的其他拒绝项保持有效。" });
			if (!selected || this.session !== session || this.tuiLifecycleGeneration !== generation) return;
			const record = records[choices.indexOf(selected)];
			if (!record) return;
			const action = await ui.select("撤销这条拒绝记录？", ["返回", "撤销这条记录"], { kind: "permission",
				details: `${record.summary}\n来源：${record.source === "legacy" ? "历史来源不明" : "用户明确拒绝"}\n原因：${record.reason ?? "未记录"}\n请求标识：${record.key}\n撤销不会直接批准操作。` });
			if (action !== "撤销这条记录" || this.session !== session || this.tuiLifecycleGeneration !== generation) return;
			const removed = session.revokePermissionRefusal(record.key);
			this.showExtensionNotify(removed ? "拒绝记录已撤销；后续请求仍按当前规则授权。" : "这条记录已不存在。", "info");
		} catch (error) { this.showExtensionNotify(error instanceof Error ? error.message : String(error), "error"); }
	}

	private async handleWorkingDirectoryCommand(text: string): Promise<void> {
		const current = this.session.settingsManager.getSessionDirectories();
		if (text === "/dirs") {
			this.showExtensionNotify([this.session.sessionManager.getCwd(), ...current].join("\n"), "info");
			return;
		}
		const separator = text.indexOf(" "), command = separator < 0 ? text : text.slice(0, separator);
		let target = separator < 0 ? "" : text.slice(separator + 1).trim();
		if (target.length > 1 && (target[0] === '"' && target.endsWith('"') || target[0] === "'" && target.endsWith("'"))) target = target.slice(1, -1);
		if (!target) { this.showExtensionNotify("用法：" + command + " <directory>；/dirs 查看当前工作目录", "warning"); return; }
		try {
			const absolute = path.resolve(this.session.sessionManager.getCwd(), target);
			const directories = [...current];
			if (command === "/add-dir") directories.push(canonicalSessionDirectory(absolute));
			else {
				let index = -1;
				for (let i = 0; i < directories.length; i++) if (path.relative(directories[i]!, absolute) === "") { index = i; break; }
				if (index < 0) {
					const canonical = canonicalSessionDirectory(absolute, false);
					for (let i = 0; i < directories.length; i++) if (path.relative(directories[i]!, canonical) === "") { index = i; break; }
				}
				if (index < 0) throw new Error("该目录不在当前附加工作区中");
				directories.splice(index, 1);
			}
			const result = await this.runtimeHost.setWorkingDirectories(directories);
			if (!result.cancelled) this.showExtensionNotify("工作目录已更新：\n" + [this.session.sessionManager.getCwd(), ...directories].join("\n"), "info");
		} catch (error) { this.showExtensionNotify(error instanceof Error ? error.message : String(error), "error"); }
	}

	private createExtensionUIContext(extensionUiGeneration = this.extensionUiGeneration): ExtensionUIContext {
		return {
			questionPage: (page, opts) => this.extensionUiGeneration !== extensionUiGeneration
				? Promise.resolve(undefined)
				: this.openExtensionSelector({ ...opts, kind: "question" }, "question", page.title,
					(finish) => InteractionPanel.forQuestion(page, this.ui.terminal, finish)),
			select: (title, options, opts) => this.extensionUiGeneration !== extensionUiGeneration
				? Promise.resolve(undefined)
				: this.showExtensionSelector(title, options, opts, opts?.kind),
			confirm: (title, message, opts) => this.extensionUiGeneration !== extensionUiGeneration
				? Promise.resolve(false)
				: this.showExtensionConfirm(title, message, opts),
			input: (title, placeholder, opts) => this.extensionUiGeneration !== extensionUiGeneration
				? Promise.resolve(undefined)
				: this.showExtensionInput(title, placeholder, opts),
			notify: (message, type) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.showExtensionNotify(message, type);
			},
			onTerminalInput: (handler) => this.extensionUiGeneration !== extensionUiGeneration
				? NOOP_EXTENSION_TERMINAL_INPUT_UNSUBSCRIBE
				: this.addExtensionTerminalInputListener(handler),
			setStatus: (key, text) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.setExtensionStatus(key, text);
			},
			setWorkingMessage: (message) => {
				if (this.extensionUiGeneration !== extensionUiGeneration) return;
				this.workingMessage = message;
				if (this.activeStatusIndicator?.kind === "working") {
					this.activeStatusIndicator.setMessage(message ?? this.defaultWorkingMessage);
				}
			},
			setWorkingVisible: (visible) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.setWorkingVisible(visible);
			},
			setWorkingIndicator: (options) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.setWorkingIndicator(options);
			},
			setHiddenThinkingLabel: (label) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.setHiddenThinkingLabel(label);
			},
			setWidget: (key, content, options) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.setExtensionWidget(key, content, options);
			},
			setFooter: (factory) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.setExtensionFooter(factory);
			},
			setHeader: (factory) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.setExtensionHeader(factory);
			},
			setTitle: (title) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.ui.terminal.setTitle(title);
			},
			custom: (factory, options) => this.extensionUiGeneration !== extensionUiGeneration
				? Promise.resolve(undefined as never)
				: this.showExtensionCustom(factory, options),
			pasteToEditor: (text) => {
				if (this.extensionUiGeneration === extensionUiGeneration) {
					if (this.editor.acceptPaste) this.editor.acceptPaste(text);
					else this.editor.handleInput(`\x1b[200~${text}\x1b[201~`);
				}
			},
			setEditorText: (text) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.editor.setText(text);
			},
			getEditorText: () => this.editor.getExpandedText?.() ?? this.editor.getText(),
			editor: (title, prefill) => this.extensionUiGeneration !== extensionUiGeneration
				? Promise.resolve(undefined)
				: this.showExtensionEditor(title, prefill),
			addAutocompleteProvider: (factory) => {
				if (this.extensionUiGeneration !== extensionUiGeneration) return;
				this.autocompleteProviderWrappers.push(factory);
				this.setupAutocompleteProvider();
			},
			setEditorComponent: (factory) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.setCustomEditorComponent(factory);
			},
			getEditorComponent: () => this.editorComponentFactory,
			get theme() {
				return theme;
			},
			getAllThemes: () => getAvailableThemesWithPaths(),
			getTheme: (name) => getThemeByName(name),
			setTheme: (themeOrName) => {
				if (this.extensionUiGeneration !== extensionUiGeneration) {
					return { success: false, error: "UI not available" };
				}
				if (themeOrName instanceof Theme) {
					return this.themeController.setThemeInstance(themeOrName);
				}
				const result = this.themeController.setThemeName(themeOrName);
				if (result.success) {
					if (this.settingsManager.getTheme() !== themeOrName) {
						this.settingsManager.setTheme(themeOrName);
					}
				}
				return result;
			},
			getToolsExpanded: () => this.toolOutputExpanded,
			setToolsExpanded: (expanded) => {
				if (this.extensionUiGeneration === extensionUiGeneration) this.setToolsExpanded(expanded);
			},
		};
	}

	private closeExtensionUiContext(): void {
		this.extensionUiGeneration++;
		this.session.extensionRunner?.setUIContext?.(undefined);
	}

	/**
	 * Show a selector for extensions.
	 */
	private showExtensionSelector(
		title: string,
		options: string[],
		opts?: ExtensionUISelectOptions,
		blockedKind: "question" | "permission" = "question",
		statusTitle = title,
	): Promise<string | undefined> {
		return this.openExtensionSelector<string>(opts, blockedKind, statusTitle, (finish, onAbort) => {
			const permission = blockedKind === "permission" || opts?.kind === "permission";
			if (!permission && opts?.kind === "question") {
				const panel = new InteractionPanel("", options.map(sanitizeDialogChoice), this.ui.terminal,
					index => finish(index === undefined ? undefined : options[index]), !!opts.menu);
				panel.setQuestion(title, opts.details);
				return panel;
			}
			if (opts?.menu && !opts.kind && opts.details === undefined && !permission) {
				return new MenuPanel(title, options, opts.menu, this.ui.terminal, finish);
			}
			return new ExtensionSelectorComponent(title, options, finish, onAbort,
				{ tui: this.ui, initialIndex: opts?.initialIndex, details: opts?.details ?? (permission ? title : undefined), onToggleToolsExpanded: () => this.toggleToolOutputExpansion() });
		});
	}

	private openExtensionSelector<T>(
		opts: ExtensionUISelectOptions | undefined,
		blockedKind: "question" | "permission",
		statusTitle: string,
		create: (finish: (value?: T) => void, cancel: () => void) => ExtensionSelectorComponent | InteractionPanel | MenuPanel,
	): Promise<T | undefined> {
		if (!opts?.signal?.aborted) this.dismissInfoPanel();
		return new Promise((resolve, reject) => {
			if (opts?.signal?.aborted || this.extensionSelector || this.extensionInput || this.extensionEditor || this.activeExtensionCustomCancel || this.activeSelectorToken) {
				resolve(undefined);
				return;
			}
			let settled = false;
			let component: ExtensionSelectorComponent | InteractionPanel | MenuPanel | undefined;
			const finish = (value?: T) => {
				if (settled) return;
				settled = true;
				opts?.signal?.removeEventListener("abort", onAbort);
				if (component && this.extensionSelector === component) {
					this.extensionSelectorCancel = undefined;
				this.hideExtensionSelector();
				}
				resolve(value);
			};
			const onAbort = () => finish();
			opts?.signal?.addEventListener("abort", onAbort, { once: true });
			try {
				component = create(finish, onAbort);
				this.extensionSelector = component;
				this.extensionSelectorCancel = onAbort;
				this.programStatus?.setBlocked("extension-dialog", blockedKind, statusTitle);
				// Keep protected details outside the shrinkable editor dock. Their controls
				// use the full terminal height. Ordinary menus reserve the status row.
				const placement = component instanceof InteractionPanel
					? opts?.menu ? MENU_OVERLAY : { width: 88, maxHeight: "100%" as const, anchor: "bottom-left" as const }
					: blockedKind === "permission" || opts?.details !== undefined || opts?.kind === "permission"
						? { width: "100%" as const, maxHeight: "100%" as const, anchor: "bottom-left" as const }
						: MENU_OVERLAY;
				this.extensionSelectorOverlay = this.ui.showOverlay(component, placement);
			} catch (error) {
				opts?.signal?.removeEventListener("abort", onAbort);
				if (this.extensionSelector === component) {
					this.extensionSelector = undefined;
					this.extensionSelectorCancel = undefined;
					this.programStatus?.setBlocked("extension-dialog");
				}
				component?.dispose();
				reject(error);
			}
		});
	}

	/**
	 * Hide the extension selector.
	 */
	private hideExtensionSelector(): void {
		this.programStatus?.setBlocked("extension-dialog");
		const cancel = this.extensionSelectorCancel;
		this.extensionSelectorCancel = undefined;
  this.extensionSelector?.dispose();
  const overlay = this.extensionSelectorOverlay;
  this.extensionSelectorOverlay = undefined;
  this.extensionSelector = undefined;
  cancel?.();
  if (overlay) overlay.hide();
  else {
   this.editorContainer.clear();
   this.editorContainer.addChild(this.editor);
   this.ui.setFocus(this.editor);
   this.ui.requestRender();
  }
	}

	/**
	 * Show a confirmation dialog for extensions.
	 */
	private async showExtensionConfirm(
		title: string,
		message: string,
		opts?: ExtensionUIConfirmOptions,
	): Promise<boolean> {
		const result = await this.showExtensionSelector(title, ["是", "否"],
			{ signal: opts?.signal, kind: "permission", initialIndex: opts?.defaultNo ? 1 : 0, details: title + "\n" + message }, "permission", title);
		return result === "是";
	}

	private async promptForMissingSessionCwd(error: MissingSessionCwdError): Promise<string | undefined> {
		const confirmed = await this.showExtensionConfirm(
			"Session cwd not found",
			formatMissingSessionCwdPrompt(error.issue),
		);
		return confirmed ? error.issue.fallbackCwd : undefined;
	}

	/**
	 * Show a text input for extensions.
	 */
	private showExtensionInput(
		title: string,
		placeholder?: string,
		opts?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		if (!opts?.signal?.aborted) this.dismissInfoPanel();
		return new Promise((resolve, reject) => {
			if (opts?.signal?.aborted || this.extensionSelector || this.extensionInput || this.extensionEditor || this.activeExtensionCustomCancel || this.activeSelectorToken) {
				resolve(undefined);
				return;
			}
			let settled = false;
			let component: ExtensionInputComponent | undefined;
			const finish = (value?: string) => {
				if (settled) return;
				settled = true;
				opts?.signal?.removeEventListener("abort", onAbort);
				if (component && this.extensionInput === component) {
					this.extensionInputCancel = undefined;
				this.hideExtensionInput();
				}
				resolve(value);
			};
			const onAbort = () => finish();
			opts?.signal?.addEventListener("abort", onAbort, { once: true });
			try {
				component = new ExtensionInputComponent(title, placeholder, finish, onAbort,
					{ tui: this.ui });
				this.extensionInput = component;
				this.extensionInputCancel = onAbort;
				this.programStatus?.setBlocked("extension-dialog", "question", title);
				this.extensionInputOverlay = this.ui.showOverlay(component, MENU_OVERLAY);
			} catch (error) {
				opts?.signal?.removeEventListener("abort", onAbort);
				if (this.extensionInput === component) {
					this.extensionInput = undefined;
					this.extensionInputCancel = undefined;
					this.programStatus?.setBlocked("extension-dialog");
				}
				component?.dispose();
				reject(error);
			}
		});
	}

	/**
	 * Hide the extension input.
	 */
	private hideExtensionInput(): void {
		this.programStatus?.setBlocked("extension-dialog");
		const cancel = this.extensionInputCancel;
		this.extensionInputCancel = undefined;
		this.extensionInput?.dispose();
		const overlay = this.extensionInputOverlay;
		this.extensionInputOverlay = undefined;
		this.extensionInput = undefined;
		cancel?.();
		overlay?.hide();
	}

	private cancelExtensionDialogs(): void {
		this.extensionSelector?.cancel();
		this.extensionInput?.cancel();
		this.extensionEditor?.cancel();
	}

	private setActiveLoginDialog(dialog: LoginDialogComponent): void {
		this.cancelActiveLoginDialog();
		this.activeLoginDialog = dialog;
		this.programStatus?.setBlocked("login", "auth", "Log in");
	}

	private releaseActiveLoginDialog(dialog: LoginDialogComponent): boolean {
		if (this.activeLoginDialog !== dialog) return false;
		this.activeLoginDialog = undefined;
		dialog.clearAuthUrl();
		this.programStatus?.setBlocked("login");
		return true;
	}

	private cancelActiveLoginDialog(): void {
		const dialog = this.activeLoginDialog;
		this.activeLoginDialog = undefined;
		this.programStatus?.setBlocked("login");
		this.cancelActiveAuthSelector();
		dialog?.cancel();
	}

	private cancelActiveAuthSelector(): void {
		const selector = this.activeAuthSelector;
		this.activeAuthSelector = undefined;
		selector?.cancel();
	}

	private cancelActiveProviderAuthentication(): void {
		this.providerAuthenticationGeneration++;
		const controller = this.activeProviderAuthenticationController;
		this.activeProviderAuthenticationController = undefined;
		controller?.abort();
		const timeout = this.activeProviderAuthenticationTimeout;
		this.activeProviderAuthenticationTimeout = undefined;
		if (timeout !== undefined) clearTimeout(timeout);
	}

	private cancelActiveStartupModelRefresh(): void {
		this.startupModelRefreshGeneration++;
		const controller = this.activeStartupModelRefreshController;
		this.activeStartupModelRefreshController = undefined;
		const timeout = this.activeStartupModelRefreshTimeout;
		this.activeStartupModelRefreshTimeout = undefined;
		if (timeout !== undefined) clearTimeout(timeout);
		controller?.abort();
	}

	private finishTmuxShow(
		slot: 1 | 2,
		processOwner: ReturnType<typeof spawn>,
		generation: number,
		value: string | undefined,
	): void {
		if (this.startupDiagnosticsGeneration !== generation) return;
		if (slot === 1) {
			if (this.activeTmuxExtendedKeysProcess !== processOwner) return;
			const timeout = this.activeTmuxExtendedKeysTimeout;
			const resolve = this.activeTmuxExtendedKeysResolve;
			this.activeTmuxExtendedKeysProcess = undefined;
			this.activeTmuxExtendedKeysTimeout = undefined;
			this.activeTmuxExtendedKeysResolve = undefined;
			if (timeout !== undefined) clearTimeout(timeout);
			resolve?.(value);
			return;
		}
		if (this.activeTmuxExtendedKeysFormatProcess !== processOwner) return;
		const timeout = this.activeTmuxExtendedKeysFormatTimeout;
		const resolve = this.activeTmuxExtendedKeysFormatResolve;
		this.activeTmuxExtendedKeysFormatProcess = undefined;
		this.activeTmuxExtendedKeysFormatTimeout = undefined;
		this.activeTmuxExtendedKeysFormatResolve = undefined;
		if (timeout !== undefined) clearTimeout(timeout);
		resolve?.(value);
	}

	private cancelActiveStartupDiagnostics(): void {
		this.startupDiagnosticsGeneration++;
		const firstProcess = this.activeTmuxExtendedKeysProcess;
		const firstTimeout = this.activeTmuxExtendedKeysTimeout;
		const firstResolve = this.activeTmuxExtendedKeysResolve;
		this.activeTmuxExtendedKeysProcess = undefined;
		this.activeTmuxExtendedKeysTimeout = undefined;
		this.activeTmuxExtendedKeysResolve = undefined;
		if (firstTimeout !== undefined) clearTimeout(firstTimeout);
		firstProcess?.kill();
		firstResolve?.(undefined);

		const secondProcess = this.activeTmuxExtendedKeysFormatProcess;
		const secondTimeout = this.activeTmuxExtendedKeysFormatTimeout;
		const secondResolve = this.activeTmuxExtendedKeysFormatResolve;
		this.activeTmuxExtendedKeysFormatProcess = undefined;
		this.activeTmuxExtendedKeysFormatTimeout = undefined;
		this.activeTmuxExtendedKeysFormatResolve = undefined;
		if (secondTimeout !== undefined) clearTimeout(secondTimeout);
		secondProcess?.kill();
		secondResolve?.(undefined);
	}

	private startStartupModelRefresh(): void {
		this.cancelActiveStartupModelRefresh();
		const controller = new AbortController();
		const generation = ++this.startupModelRefreshGeneration;
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		this.activeStartupModelRefreshController = controller;
		const timeout = setTimeout(
			InteractiveMode.handleStartupModelRefreshTimeout,
			15_000,
			this,
			controller,
			generation,
		);
		this.activeStartupModelRefreshTimeout = timeout;
		this.observeLifecyclePromise(
			this.refreshStartupModelCatalogs(controller, generation, lifecycleGeneration, timeout),
		);
	}

	private async refreshStartupModelCatalogs(
		controller: AbortController,
		generation: number,
		lifecycleGeneration: number,
		timeout: ReturnType<typeof setTimeout>,
	): Promise<void> {
		try {
			await refreshModelCatalogs(this.session.modelRuntime, controller.signal);
			if (
				this.activeStartupModelRefreshController !== controller ||
				this.startupModelRefreshGeneration !== generation ||
				this.tuiLifecycleGeneration !== lifecycleGeneration
			) {
				return;
			}
			this.updateAvailableProviderCount();
		} catch {
			// Startup refresh is best-effort; cancellation and catalog errors are silent.
		} finally {
			clearTimeout(timeout);
			if (this.activeStartupModelRefreshTimeout === timeout) this.activeStartupModelRefreshTimeout = undefined;
			if (
				this.activeStartupModelRefreshController === controller &&
				this.startupModelRefreshGeneration === generation
			) {
				this.activeStartupModelRefreshController = undefined;
			}
		}
	}

	private cancelActiveModelLookup(): void {
		this.modelLookupGeneration++;
		this.modelLookupTimedOutGeneration = 0;
		const controller = this.activeModelLookupController;
		this.activeModelLookupController = undefined;
		controller?.abort();
		const timeout = this.activeModelLookupTimeout;
		this.activeModelLookupTimeout = undefined;
		if (timeout !== undefined) clearTimeout(timeout);
	}

	private cancelActiveExtensionCustom(): void {
		const cancel = this.activeExtensionCustomCancel;
		this.activeExtensionCustomCancel = undefined;
		cancel?.();
	}

	private releaseExtensionUiOwners(): void {
		let releaseError: unknown;
		let releaseFailed = false;
		if (this.extensionWidgetsAbove !== undefined) {
			for (const widget of this.extensionWidgetsAbove.values()) {
				try {
					widget.dispose?.();
				} catch (error) {
					if (!releaseFailed) {
						releaseFailed = true;
						releaseError = error;
					}
				}
			}
		}
		if (this.extensionWidgetsBelow !== undefined) {
			for (const widget of this.extensionWidgetsBelow.values()) {
				try {
					widget.dispose?.();
				} catch (error) {
					if (!releaseFailed) {
						releaseFailed = true;
						releaseError = error;
					}
				}
			}
		}
		this.extensionWidgetsAbove?.clear();
		this.extensionWidgetsBelow?.clear();
		try {
			this.customFooter?.dispose?.();
		} catch (error) {
			if (!releaseFailed) {
				releaseFailed = true;
				releaseError = error;
			}
		}
		try {
			this.customHeader?.dispose?.();
		} catch (error) {
			if (!releaseFailed) {
				releaseFailed = true;
				releaseError = error;
			}
		}
		this.customFooter = undefined;
		this.customHeader = undefined;
		this.widgetContainerAbove?.clear();
		this.widgetContainerBelow?.clear();
		this.footerContainer?.clear();
		this.headerContainer?.clear();
		if (releaseFailed) throw releaseError;
	}

	/**
	 * Show a multi-line editor for extensions (with Ctrl+G support).
	 */
	private showExtensionEditor(title: string, prefill?: string): Promise<string | undefined> {
		this.dismissInfoPanel();
  if (this.extensionSelector || this.extensionInput || this.extensionEditor || this.activeExtensionCustomCancel) return Promise.resolve(undefined);
		return new Promise((resolve) => {
			this.extensionEditor = new ExtensionEditorComponent(
				this.ui,
				this.keybindings,
				title,
				prefill,
				(value) => {
					this.hideExtensionEditor();
					resolve(value);
				},
				() => {
					this.hideExtensionEditor();
					resolve(undefined);
				},
				undefined,
				this.settingsManager.getExternalEditorCommand(),
				this.handleLifecyclePromiseRejection,
			);

			this.disposeActiveSelector();
			this.editorContainer.clear();
			this.editorContainer.addChild(this.extensionEditor);
			this.ui.setFocus(this.extensionEditor);
			this.programStatus?.setBlocked("extension-dialog", "question", title);
			this.ui.requestRender();
		});
	}

	/**
	 * Hide the extension editor.
	 */
	private hideExtensionEditor(): void {
		this.programStatus?.setBlocked("extension-dialog");
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.extensionEditor = undefined;
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	}

	/**
	 * Set a custom editor component from an extension.
	 * Pass undefined to restore the default editor.
	 */
	private setCustomEditorComponent(factory: EditorFactory | undefined): void {
  if (this.extensionSelector || this.extensionInput) throw new Error("Close the active approval dialog before replacing the editor");
		this.editorComponentFactory = factory;

		// Save text from current editor before switching
		const currentText = this.editor.getText();
		const previousAttachmentEditor = this.getAttachmentEditor();
		previousAttachmentEditor?.setAttachmentIds([]);
		previousAttachmentEditor?.setAttachmentText("");

		this.disposeActiveSelector();
		this.editorContainer.clear();

		if (factory) {
			// Create the custom editor with tui, theme, and keybindings
			const newEditor = factory(this.ui, getEditorTheme(), this.keybindings);

			// Wire up callbacks from the default editor
			newEditor.onSubmit = this.defaultEditor.onSubmit;
			newEditor.onChange = this.defaultEditor.onChange;

			// Copy text from previous editor
			newEditor.setText(currentText);

			// Copy appearance settings if supported
			if (newEditor.borderColor !== undefined) {
				newEditor.borderColor = this.defaultEditor.borderColor;
			}
			if (newEditor.setPaddingX !== undefined) {
				newEditor.setPaddingX(this.defaultEditor.getPaddingX());
			}
			if (newEditor.setAutocompleteMaxVisible !== undefined) {
				newEditor.setAutocompleteMaxVisible(this.defaultEditor.getAutocompleteMaxVisible());
			}

			// Set autocomplete if supported
			if (newEditor.setAutocompleteProvider && this.autocompleteProvider) {
				newEditor.setAutocompleteProvider(this.autocompleteProvider);
			}

			// If extending CustomEditor, copy app-level handlers
			// Use duck typing since instanceof fails across jiti module boundaries
			const customEditor = newEditor as unknown as Record<string, unknown>;
			if ("actionHandlers" in customEditor && customEditor.actionHandlers instanceof Map) {
				if (!customEditor.onEscape) {
					customEditor.onEscape = () => this.defaultEditor.onEscape?.();
				}
				if (!customEditor.onCtrlD) {
					customEditor.onCtrlD = () => this.defaultEditor.onCtrlD?.();
				}
				if (!customEditor.onPasteImage) {
					customEditor.onPasteImage = () => this.defaultEditor.onPasteImage?.();
				}
				if (!customEditor.onExtensionShortcut) {
					customEditor.onExtensionShortcut = (data: string) => this.defaultEditor.onExtensionShortcut?.(data);
				}
				// Copy action handlers (clear, suspend, model switching, etc.)
				for (const [action, handler] of this.defaultEditor.actionHandlers) {
					(customEditor.actionHandlers as Map<string, () => void>).set(action, handler);
				}
			}

			this.editor = newEditor;
		} else {
			// Restore default editor with text from custom editor
			this.defaultEditor.setText(currentText);
			this.editor = this.defaultEditor;
		}

		const attachmentEditor = this.getAttachmentEditor();
		if (attachmentEditor) {
			attachmentEditor.onEmptyPaste = this.handleClipboardPasteAction;
			attachmentEditor.onPaste = this.defaultEditor.onPaste;
			attachmentEditor.onAttachmentSelectionChange = this.refreshImageDraft;
			attachmentEditor.onRemoveAttachment = this.removeDraftAttachment;
		}
		this.refreshImageDraft();
		this.editorContainer.addChild(this.editor as Component);
		this.ui.setFocus(this.editor as Component);
		this.ui.requestRender();
	}

	/**
	 * Show a notification for extensions.
	 */
	private showExtensionNotify(message: string, type?: "info" | "warning" | "error"): void {
		if (type === "error") {
			this.showError(message);
		} else if (type === "warning") {
			this.showWarning(message);
		} else {
			this.showStatus(message);
		}
	}

	/** Show a custom component with keyboard focus. Overlay mode renders on top of existing content. */
	private async showExtensionCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: {
			overlay?: boolean;
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			onHandle?: (handle: OverlayHandle) => void;
		},
	): Promise<T> {
  if (this.extensionSelector || this.extensionInput || this.extensionEditor) throw new Error("Another dialog is active");
  this.cancelActiveExtensionCustom();
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		const savedText = this.editor.getText();
		const isOverlay = options?.overlay ?? false;

		const restoreEditor = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.editor.setText(savedText);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		return new Promise((resolve, reject) => {
			let component: Component & { dispose?(): void };
			let overlayHandle: OverlayHandle | undefined;
			let closed = false;
			const cancel = () => {
				if (closed) return;
				closed = true;
				if (this.activeExtensionCustomCancel === cancel) this.activeExtensionCustomCancel = undefined;
				if (isOverlay) {
					overlayHandle?.hide();
				} else {
					this.editorContainer.clear();
					this.editorContainer.addChild(this.editor);
				}
				try {
					component?.dispose?.();
				} catch {}
				resolve(undefined as T);
			};
			this.activeExtensionCustomCancel = cancel;

			const close = (result: T) => {
				if (closed) return;
				closed = true;
				if (this.activeExtensionCustomCancel === cancel) this.activeExtensionCustomCancel = undefined;
				if (isOverlay) overlayHandle?.hide();
				else restoreEditor();
				// Note: both branches above already call requestRender
				resolve(result);
				try {
					component?.dispose?.();
				} catch {
					/* ignore dispose errors */
				}
			};

			let factoryResult: (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>;
			try {
				factoryResult = factory(this.ui, theme, this.keybindings, close);
			} catch (error) {
				closed = true;
				if (this.activeExtensionCustomCancel === cancel) this.activeExtensionCustomCancel = undefined;
				reject(error);
				return;
			}
			Promise.resolve(factoryResult)
				.then((c) => {
					if (closed || this.tuiLifecycleGeneration !== lifecycleGeneration) {
						try {
							c.dispose?.();
						} catch {}
						if (!closed) cancel();
						return;
					}
					component = c;
					if (isOverlay) {
						// Resolve overlay options - can be static or dynamic function
						const resolveOptions = (): OverlayOptions | undefined => {
							if (options?.overlayOptions) {
								const opts =
									typeof options.overlayOptions === "function"
										? options.overlayOptions()
										: options.overlayOptions;
								return opts;
							}
							// Fallback: use component's width property if available
							const w = (component as { width?: number }).width;
							return w ? { width: w } : undefined;
						};
						overlayHandle = this.ui.showOverlay(component, resolveOptions());
						// Expose handle to caller for visibility control
						options?.onHandle?.(overlayHandle);
					} else {
						this.disposeActiveSelector();
						this.editorContainer.clear();
						this.editorContainer.addChild(component);
						this.ui.setFocus(component);
						this.ui.requestRender();
					}
				})
				.catch((err) => {
					if (closed) return;
					closed = true;
					if (this.activeExtensionCustomCancel === cancel) this.activeExtensionCustomCancel = undefined;
					if (isOverlay) overlayHandle?.hide();
					else restoreEditor();
					reject(err);
				});
		});
	}

	/**
	 * Show an extension error in the UI.
	 */
	private showExtensionError(extensionPath: string, error: string, stack?: string, toolCallId?: string): void {
		if (toolCallId) {
			// An associated view of the canonical tool failure, not a second execution.
			const diagnostic = new CustomMessageComponent({ role: "custom", customType: "tool-hook-diagnostic",
				content: "", display: true, timestamp: Date.now(), details: {
					callId: toolCallId.slice(0, 256), extension: extensionPath.slice(0, 512),
					diagnostic: (stack ?? error).slice(0, 8192),
				} }, renderToolHookDiagnostic);
   diagnostic.setExpanded(this.toolOutputExpanded);
			this.chatContainer.addChild(diagnostic);
			this.ui.requestRender();
			return;
		}
		const errorMsg = `Extension "${extensionPath}" error: ${error}`;
		const errorText = new Text(theme.fg("error", errorMsg), 1, 0);
		this.chatContainer.addChild(errorText);
		if (stack) {
			// Show stack trace in dim color, indented
			const stackLines = stack
				.split("\n")
				.slice(1) // Skip first line (duplicates error message)
				.map((line) => theme.fg("dim", `  ${line.trim()}`))
				.join("\n");
			if (stackLines) {
				this.chatContainer.addChild(new Text(stackLines, 1, 0));
			}
		}
		this.ui.requestRender();
	}

	// =========================================================================
	// Key Handlers
	// =========================================================================

	private returnToBottomOnEscape(): boolean {
		if (!this.renderer.scrollToBottomIfNeeded()) return false;
		this.lastEscapeTime = 0;
		return true;
	}

	private setupKeyHandlers(): void {
		// Set up handlers on defaultEditor - they use this.editor for text access
		// so they work correctly regardless of which editor is active
		this.defaultEditor.onEscape = () => {
			if (this.returnToBottomOnEscape()) return;
			if (this.session.isStreaming) {
				this.restoreQueuedMessagesToEditor({ abort: true });
			} else if (this.session.isBashRunning) {
				this.session.abortBash();
			} else if (this.isBashMode) {
				this.editor.setText("");
				this.isBashMode = false;
				this.updateEditorBorderColor();
			} else if (!this.editor.getText().trim()) {
				// Double-escape with empty editor triggers /tree, /fork, or nothing based on setting
				const action = this.settingsManager.getDoubleEscapeAction();
				if (action !== "none") {
					const now = Date.now();
					if (now - this.lastEscapeTime < 500) {
						if (action === "tree") {
							this.showTreeSelector();
						} else {
							this.showUserMessageSelector();
						}
						this.lastEscapeTime = 0;
					} else {
						this.lastEscapeTime = now;
					}
				}
			}
		};

		// Register app action handlers
		this.defaultEditor.onAction("app.clear", () => this.handleCtrlC());
		this.defaultEditor.onCtrlD = () => this.handleCtrlD();
		this.defaultEditor.onAction("app.suspend", this.handleSuspendAction);
		this.defaultEditor.onAction("app.thinking.cycle", () => this.cycleThinkingLevel());
		this.defaultEditor.onAction("app.model.cycleForward", () => this.cycleModel("forward"));
		this.defaultEditor.onAction("app.model.cycleBackward", () => this.cycleModel("backward"));

		// Global debug handler on TUI (works regardless of focus)
		this.ui.onDebug = () => this.handleDebugCommand();
		this.renderer.onPasteIssue = reason => this.showWarning(reason === "overflow"
			? "粘贴过大，已丢弃。若终端未结束粘贴，按 Ctrl+C 恢复输入。"
			: "已中止粘贴。若终端未结束粘贴，再按 Ctrl+C 恢复输入。");
		this.defaultEditor.onAction("app.model.select", () => this.showModelSelector());
		this.defaultEditor.onAction("app.tools.expand", () => this.toggleToolOutputExpansion());
		this.defaultEditor.onAction("app.thinking.toggle", () => this.toggleThinkingBlockVisibility());
		this.defaultEditor.onAction("app.editor.external", this.handleExternalEditorAction);
		this.defaultEditor.onAction("app.message.copy", this.handleCopyMessageAction);
		this.defaultEditor.onAction("app.message.followUp", () => this.handleFollowUp());
		this.defaultEditor.onAction("app.message.dequeue", () => this.handleDequeue());
		this.defaultEditor.onAction("app.session.new", () => this.handleClearCommand());
		this.defaultEditor.onAction("app.session.tree", () => this.showTreeSelector());
		this.defaultEditor.onAction("app.session.fork", () => this.showUserMessageSelector());
		this.defaultEditor.onAction("app.session.resume", () => this.showSessionSelector());

		this.defaultEditor.onChange = (text: string) => {
			const wasBashMode = this.isBashMode;
			this.isBashMode = text.trimStart().startsWith("!");
			if (wasBashMode !== this.isBashMode) {
				this.updateEditorBorderColor();
			}
		};

		// All explicit clipboard gestures enter the same host-owned draft operation.
		this.defaultEditor.onPasteImage = this.handleClipboardPasteAction;
		this.defaultEditor.onEmptyPaste = this.handleClipboardPasteAction;
		this.defaultEditor.onAttachmentSelectionChange = this.refreshImageDraft;
		this.defaultEditor.onRemoveAttachment = this.removeDraftAttachment;
		this.defaultEditor.onPaste = (text) => {
			const paths = parseImagePaths(text);
			if (!paths) return false;
			void this.addDraftImageFiles(paths).catch(this.reportImageError);
			return true;
		};
	}

	private async handleRightClickPaste(): Promise<void> {
		const target = this.renderer.getFocusedComponent();
		const handleInput = target?.handleInput;
		if (!target || !handleInput) return;
		if (target === this.editor) { await this.handleClipboardPaste(); return; }
		try {
			const text = await readClipboardText();
			if (!text || this.renderer.getFocusedComponent() !== target) return;
			if (target.acceptPaste) target.acceptPaste(text);
			else handleInput.call(target, `\x1b[200~${text}\x1b[201~`);
			this.ui.requestRender();
		} catch {
			// Silently ignore clipboard errors (may not have permission, etc.)
		}
	}

	private readonly reportImageError = (error: unknown): void => { this.showWarning(error instanceof Error ? error.message : String(error)); };
	private async addDraftImageFiles(paths: readonly string[]): Promise<void> {
		if (this.clipboardPending) throw new Error("正在读取剪贴板，请稍后再试");
		await this.imageDraft.addFiles(paths, this.sessionManager.getCwd());
	}
	private async handleClipboardPaste(): Promise<void> {
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		if (this.clipboardPending) { this.showWarning("正在读取剪贴板，请稍后再试"); return; }
		if (this.imageDraft.busy) { this.showWarning("正在添加图片，请稍后再试"); return; }
		const target = this.editor;
		if (this.renderer.getFocusedComponent() !== target) return;
		this.clipboardPending = true;
		const controller = new AbortController(); this.clipboardAbort = controller;
		const sessionId = this.sessionManager.getSessionId();
		const draftId = this.imageDraft.id;
		const isCurrent = (): boolean => this.tuiLifecycleGeneration === lifecycleGeneration && !controller.signal.aborted && draftId === this.imageDraft.id && sessionId === this.sessionManager.getSessionId() && this.editor === target && this.renderer.getFocusedComponent() === target;
		let record: ReturnType<ImageAttachmentDraft["begin"]> | undefined;
		try {
			let capacityError: unknown;
			try { record = this.imageDraft.begin("截图.png", "clipboard"); }
			catch (error) {
				if (this.imageDraft.items.length < IMAGE_ATTACHMENT_LIMITS.count) throw error;
				capacityError = error;
			}
			// Text remains editable at capacity; no unreserved image read is started.
			const image = record ? await this.readClipboardImageForPaste() : null;
			if (!isCurrent()) return;
			if (image && record) { await this.imageDraft.finish(record, image.bytes, isCurrent); return; }
			const index = record ? this.imageDraft.items.indexOf(record) : -1;
			if (index >= 0) this.imageDraft.remove(index);
			const text = await this.readClipboardTextForPaste();
			if (!isCurrent()) return;
			if (text) {
				// A path returned by text fallback is part of this already admitted
				// operation, so it must not re-enter the competing-input guard.
				const paths = parseImagePaths(text);
				if (paths) {
					await this.imageDraft.addFiles(paths, this.sessionManager.getCwd(), isCurrent);
					if (!isCurrent()) return;
				}
				else if (target.acceptPaste) target.acceptPaste(text);
				else target.handleInput?.(`\x1b[200~${text}\x1b[201~`);
				this.ui.requestRender();
			}
			else if (capacityError) throw capacityError;
			else this.showWarning("剪贴板没有图片或文本");
		} catch (error) {
			if (isCurrent()) {
				if (record && this.imageDraft.items.includes(record)) this.imageDraft.fail(record, error);
				else this.reportImageError(error);
			}
		}
		finally {
			if (record && !isCurrent()) {
				const index = this.imageDraft.items.indexOf(record);
				if (index >= 0) this.imageDraft.remove(index);
			}
			this.clipboardPending = false; if (this.clipboardAbort === controller) this.clipboardAbort = undefined;
		}
	}

	private async submitImageDraft(text: string, mode?: "steer" | "followUp"): Promise<void> {
		if (this.blockPendingClipboardSubmit(text)) return;
		if (this.imageSubmissionRecovery) { this.editor.setText(text); this.showWarning("上次提交尚未接受，请等待预检或使用 /image-recover、/image-discard 处理失败提交"); return; }
		if (this.session.isCompacting) {
			let count = 0, bytes = 0;
			for (const queued of this.compactionQueuedMessages) for (const image of queued.submission?.attachments ?? []) { count++; bytes += image.bytes; }
			for (const item of this.imageDraft.items) { count++; bytes += item.metadata?.bytes ?? 0; }
			if (count > 32 || bytes > 128 * 1024 * 1024) { this.editor.setText(text); this.showWarning("图片队列已满（32 张 / 128 MiB）"); return; }
		}
		let submitted: ReturnType<ImageAttachmentDraft["submit"]>;
		try { submitted = this.imageDraft.submit(); }
		catch (error) { this.editor.setText(text); this.reportImageError(error); return; }
		const sessionId = this.sessionManager.getSessionId();
		this.editor.setText("");
		if (this.session.isCompacting) {
			this.compactionQueuedMessages.push({ text, mode: mode ?? "steer", images: submitted.images, submission: submitted.submission });
			this.updatePendingMessagesDisplay(); return;
		}
		const recovery = { state: "pending" as "pending" | "failed", text, ...submitted, error: undefined as string | undefined };
		this.imageSubmissionRecovery = recovery; this.refreshImageDraft();
		try {
			// Ordinary Enter on an idle image draft owns its recovery if it loses admission.
			const streamingBehavior = mode ?? (this.session.isStreaming ? "steer" : undefined);
			await this.session.prompt(text, { images: submitted.images, submission: submitted.submission, streamingBehavior,
				preflightResult: accepted => {
					if (accepted && this.imageSubmissionRecovery === recovery) { this.imageSubmissionRecovery = undefined; this.refreshImageDraft(); }
				},
			});
		} catch (error) {
			if (sessionId !== this.sessionManager.getSessionId()) return;
			if (this.imageSubmissionRecovery === recovery) {
				recovery.state = "failed"; recovery.error = error instanceof Error ? error.message : String(error); this.refreshImageDraft();
			}
			this.reportImageError(error);
		}
	}

	private readClipboardImageForPaste(): ReturnType<typeof readClipboardImage> {
		return readClipboardImage({ signal: this.clipboardAbort?.signal, onUnavailable: this.reportImageError });
	}

	private readClipboardTextForPaste(): Promise<string | null> {
		return readClipboardText(this.clipboardAbort?.signal);
	}
	private blockPendingClipboardSubmit(text: string): boolean {
		if (!this.clipboardPending) return false;
		this.editor.setText(text);
		this.showWarning("剪贴板尚未就绪，完成后请再次发送");
		return true;
	}

	private cancelAudioDraft(): void {
		const draft = this.audioDraft;
		if (!draft) return;
		this.audioDraft = undefined;
		draft.modelSignal.removeEventListener("abort", this.onAudioModelChange);
		draft.cancel.abort();
		this.refreshImageDraft();
	}

	private async loadAudioDraft(raw: string): Promise<void> {
		const path = parseAudioPath(raw);
		if (!path) { this.showWarning('用法 /audio "本地 PCM16 WAV 路径"，含空格的路径请加引号'); return; }
		if (this.audioDraft || this.imageDraft.items.length || this.clipboardPending || this.session.isStreaming || this.session.isCompacting) {
			this.showWarning("请在会话空闲、附件草稿为空时添加音频。/audio-clear 取消音频"); return;
		}
		const draft = this.audioDraft = { cancel: new AbortController(), modelSignal: this.session.audioDraftModelSignal,
			ready: undefined as AudioDraft | undefined };
		draft.modelSignal.addEventListener("abort", this.onAudioModelChange, { once: true });
		this.refreshImageDraft();
		try {
			const snapshot = await this.session.prepareAudioDraft(path, draft.cancel.signal);
			if (this.audioDraft === draft) { draft.ready = snapshot; this.refreshImageDraft(); }
		} catch (error) {
			if (this.audioDraft === draft) { this.cancelAudioDraft(); this.reportImageError(error); }
		}
	}

	private async submitAudioDraft(text: string): Promise<void> {
		const draft = this.audioDraft!;
		if (!draft.ready || draft.pending || !text.trim() || this.session.isStreaming || this.session.isCompacting || this.imageDraft.items.length) {
			this.editor.setText(text);
			this.showWarning("音频需单独附在正文中，等读取完成且会话空闲后回车发送。/audio-clear 取消");
			return;
		}
		draft.pending = true;
		draft.pendingText = text;
		this.editor.setText("");
		this.refreshImageDraft();
		try {
			await this.session.prompt(text, { audioDraft: draft.ready, preflightResult: accepted => {
				if (accepted && this.audioDraft === draft) {
					this.audioDraft = undefined;
					draft.modelSignal.removeEventListener("abort", this.onAudioModelChange);
					this.refreshImageDraft();
					this.editor.addToHistory?.(text);
				}
			} });
		} catch (error) {
			if (draft.cancel.signal.aborted) return;
			if (this.audioDraft === draft) {
				draft.pending = false;
				draft.pendingText = undefined;
				if (!this.editor.getText()) this.editor.setText(text);
				this.refreshImageDraft();
			}
			this.reportImageError(error);
		}
	}

	private setupEditorSubmitHandler(): void {
		this.defaultEditor.onSubmit = async (text: string) => {
			const command = text.trim();
			// Custom editors may preserve leading whitespace. Keep ordinary message text intact.
			const isCommand = command.startsWith("/") || command.startsWith("!");
			if (isCommand) text = command;
			if (command === "/audio-clear") { this.cancelAudioDraft(); return; }
			if (command === "/audio" || command.startsWith("/audio ")) { await this.loadAudioDraft(command.slice(6)); return; }
			if (text === "/image-recover" || text === "/image-discard") {
				const recovery = this.imageSubmissionRecovery;
				if (!recovery) { this.showWarning("没有待恢复的图片提交"); return; }
				if (recovery.state === "pending") { this.showWarning("提交仍在预检，请等待结果"); return; }
				if (text === "/image-discard") { this.imageSubmissionRecovery = undefined; this.refreshImageDraft(); return; }
				if (this.imageDraft.items.length || this.imageDraft.busy || this.editor.getText()) { this.showWarning("当前草稿非空；失败提交保持独立，请处理当前草稿后再恢复，或 /image-discard 取消上次提交"); return; }
				try {
					this.imageDraft.restore(recovery.images, recovery.submission); this.editor.setText(recovery.text);
					this.imageSubmissionRecovery = undefined; this.refreshImageDraft();
				} catch (error) { this.reportImageError(error); }
				return;
			}
			if (text.startsWith("/image ")) {
				const paths = parseImagePaths(text.slice(7), true);
				if (!paths) { this.showWarning("用法：/image 带引号的本地图片路径"); return; }
				try { await this.addDraftImageFiles(paths); } catch (error) { this.reportImageError(error); }
				return;
			}
			if (text === "/image-clear") { this.clipboardAbort?.abort(); this.imageDraft.clear(); return; }
			if (text.startsWith("/image-remove ")) {
				const index = Number(text.slice(14)) - 1;
				if (Number.isInteger(index) && index >= 0 && index < this.imageDraft.items.length) this.removeDraftAttachment(this.imageDraft.items[index].id);
				else this.showWarning("用法：/image-remove 图片序号");
				return;
			}
			if (this.blockPendingClipboardSubmit(text)) return;
			if (this.audioDraft && !isCommand) { await this.submitAudioDraft(text); return; }
			if (this.imageDraft.items.length && !isCommand) { await this.submitImageDraft(text); return; }
			text = command;
			if (!text) return;

			// Handle commands
			if (text === "/permissions refusals" || text === "/permission refusals") {
				this.editor.setText("");
				await this.showPermissionRefusals();
				return;
			}
			if (text === "/permissions rules" || text === "/permission rules") {
				this.editor.setText("");
				await this.showProjectPermissionRules();
				return;
			}
			if (text === "/permissions auto" || text === "/permission auto") {
				this.editor.setText("");
				await this.showAutoReviewDenials();
				return;
			}
			if (text.startsWith("/permissions ") || text.startsWith("/permission ")) {
				this.editor.setText("");
				this.showExtensionNotify("使用 /permissions 选择权限，/permissions rules 查看本项目规则，/permissions refusals 查看和撤销历史拒绝，/permissions auto 允许重试最近被 Auto 拒绝的操作，/dirs 查看工作目录。", "warning");
				return;
			}
			if (text === "/dirs" || text === "/add-dir" || text.startsWith("/add-dir ") || text === "/remove-dir" || text.startsWith("/remove-dir ")) {
				this.editor.setText("");
				await this.handleWorkingDirectoryCommand(text);
				return;
			}
			if (text === "/add_workspace" || text.startsWith("/add_workspace ") || text === "/remove_workspace" || text.startsWith("/remove_workspace ")) {
				this.editor.setText("");
				this.showExtensionNotify("旧工作区指令已退役，请使用 /add-dir、/remove-dir 和 /dirs。", "warning");
				return;
			}
			if (text === "/permissions" || text === "/permission") {
				this.editor.setText("");
				await this.showPermissionsSelector();
				return;
			}
			if (text === "/autocompact" || text.startsWith("/autocompact ")) {
				this.editor.setText("");
				await this.handleAutoCompactionCommand(text.slice(12));
				return;
			}
			if (text === "/tool-budget" || text.startsWith("/tool-budget ")) {
				this.editor.setText("");
				this.handleToolResultBudgetCommand(text.slice(12));
				return;
			}
			if (text === "/settings") {
				this.showSettingsSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/scoped-models") {
				this.editor.setText("");
				await this.showModelsSelector();
				return;
			}
			if (text === "/swarm" || text.startsWith("/swarm ")) {
				this.editor.setText("");
				this.editor.addToHistory?.(text);
				await this.handleSwarmCommand(text);
				return;
			}
			if (text === "/model" || text.startsWith("/model ")) {
				const searchTerm = text.startsWith("/model ") ? text.slice(7).trim() : undefined;
				this.editor.setText("");
				await this.handleModelCommand(searchTerm);
				return;
			}
			if (text === "/thinking" || text.startsWith("/thinking ")) {
				const searchTerm = text.startsWith("/thinking ") ? text.slice(10).trim() : undefined;
				this.editor.setText("");
				this.handleThinkingCommand(searchTerm);
				return;
			}
			if (text === "/export" || text.startsWith("/export ")) {
				await this.handleExportCommand(text);
				this.editor.setText("");
				return;
			}
			if (text === "/import" || text.startsWith("/import ")) {
				await this.handleImportCommand(text);
				this.editor.setText("");
				return;
			}
			if (text === "/share") {
				await this.handleShareCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/copy") {
				await this.handleCopyCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/name" || text.startsWith("/name ")) {
				this.handleNameCommand(text);
				this.editor.setText("");
				return;
			}
			if (text === "/session-status") {
				this.editor.setText("");
				await this.handleSessionCommand();
				return;
			}
			if (text === "/changelog") {
				this.handleChangelogCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/hotkeys") {
				this.handleHotkeysCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/fork") {
				this.showUserMessageSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/clone") {
				this.editor.setText("");
				await this.handleCloneCommand();
				return;
			}
			if (text === "/tree") {
				this.showTreeSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/trust") {
				this.showTrustSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/login" || text.startsWith("/login ")) {
				const providerRef = text.startsWith("/login ") ? text.slice(7).trim() : undefined;
				this.editor.setText("");
				await this.handleLoginCommand(providerRef);
				return;
			}
			if (text === "/logout") {
				this.showOAuthSelector("logout");
				this.editor.setText("");
				return;
			}
			if (text === "/new") {
				this.editor.setText("");
				await this.handleClearCommand();
				return;
			}
			if (text === "/compact" || text.startsWith("/compact ")) {
				const customInstructions = text.startsWith("/compact ") ? text.slice(9).trim() : undefined;
				this.editor.setText("");
				await this.handleCompactCommand(customInstructions);
				return;
			}
			if (text === "/reload") {
				this.editor.setText("");
				await this.handleReloadCommand();
				return;
			}
			if (text === "/debug") {
				this.handleDebugCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/arminsayshi") {
				this.handleArminSaysHi();
				this.editor.setText("");
				return;
			}
			if (text === "/dementedelves") {
				this.handleDementedDelves();
				this.editor.setText("");
				return;
			}
			if (text === "/resume") {
				this.showSessionSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/quit") {
				this.editor.setText("");
				await this.shutdown();
				return;
			}

			// Handle bash command (! for normal, !! for excluded from context)
			if (text.startsWith("!")) {
				const isExcluded = text.startsWith("!!");
				const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
				if (command) {
					if (this.session.isBashRunning) {
						this.showWarning("A command is already running. Press Esc to cancel it first.");
						this.editor.setText(text);
						return;
					}
					this.editor.addToHistory?.(text);
					const bashLifecycleGeneration = this.tuiLifecycleGeneration;
					await this.handleBashCommand(command, isExcluded);
					if (this.tuiLifecycleGeneration !== bashLifecycleGeneration) return;
					this.isBashMode = false;
					this.updateEditorBorderColor();
					return;
				}
			}

			// Queue input during compaction (extension commands execute immediately)
			if (this.session.isCompacting) {
				if (this.isExtensionCommand(text)) {
					this.editor.addToHistory?.(text);
					this.editor.setText("");
					await this.session.prompt(text);
				} else {
					this.queueCompactionMessage(text, "steer");
				}
				return;
			}

			// If streaming, use prompt() with steer behavior
			// This handles extension commands (execute immediately), prompt template expansion, and queueing
			if (this.session.isStreaming) {
				this.editor.addToHistory?.(text);
				this.editor.setText("");
				const promptLifecycleGeneration = this.tuiLifecycleGeneration;
				try {
					await this.session.prompt(text, { streamingBehavior: "steer" });
				} catch (error) {
					if (this.tuiLifecycleGeneration !== promptLifecycleGeneration) return;
					throw error;
				}
				if (this.tuiLifecycleGeneration !== promptLifecycleGeneration) return;
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
				return;
			}

			// Normal message submission
			// First, move any pending bash components to chat
			this.flushPendingBashComponents();

			if (this.onInputCallback) {
				this.onInputCallback(text);
			} else {
				this.pendingUserInputs.push(text);
			}
			this.editor.addToHistory?.(text);
		};
	}

	private subscribeToAgent(): void {
		this.unsubscribe = this.session.subscribe(this.handleSessionEvent, {
			criticalAgentEnd: true,
			criticalCompactionEnd: true,
			onError: this.handleSessionEventRejection,
		});
	}

	private handleEvent(event: AgentSessionEvent): void | Promise<void> {
		if (event.type === "tool_result_budget_changed") {
			this.clearToolResultDiscoveriesAfterCanonicalHistoryReplacement();
			if (this.isInitialized) this.ui.requestRender();
			return;
		}
		if (!this.isInitialized) return this.initializeAndHandleEvent(event);

		this.footer.invalidate();
		this.programStatus?.handleEvent(event);

		switch (event.type) {
			case "agent_start":
				this.markdownLinks?.refresh();
				this.finalizeReadToolGroup();
				this.flushDeferredControls();
				this.pendingTools.clear();
				this.clearDeferredReadArtifacts();
				this.streamedToolIds.clear();
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(true);
				}
				// Restore main escape handler if retry handler is still active
				// (retry success event fires later, but we need main handler now)
				if (this.retryEscapeHandler) {
					this.defaultEditor.onEscape = this.retryEscapeHandler;
					this.retryEscapeHandler = undefined;
				}
				if (this.workingVisible) {
					this.showStatusIndicator(
						new WorkingStatusIndicator(
							this.ui,
							this.workingMessage ?? this.defaultWorkingMessage,
							this.workingIndicatorOptions,
						),
					);
				} else {
					this.clearStatusIndicator();
				}
				this.ui.requestRender();
				break;

			case "queue_update":
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
				break;

			case "entry_appended":
				if (event.entry.type === "custom") {
					this.addCustomEntryToChat(event.entry);
				}
				if (event.entry.type === "custom" || event.entry.type === "usage") this.ui.requestRender();
				break;

			case "session_info_changed":
				this.updateTerminalTitle();
				this.footer.invalidate();
				this.ui.requestRender();
				break;

			case "thinking_level_changed":
				this.footer.invalidate();
				this.updateEditorBorderColor();
				break;

			case "message_start":
				// Backoff can be cancelled before a replacement assistant ever arrives.
				if (this.retryCandidate) {
					if (event.message.role === "assistant" && this.session.retryAttempt > 0) this.collapseRetryError();
					else this.retryCandidate = undefined;
				}
				if (event.message.role === "custom") {
					this.finalizeReadToolGroup();
					this.addMessageToChat(event.message);
					this.ui.requestRender();
				} else if (event.message.role === "user") {
					this.finalizeReadToolGroup();
					this.addMessageToChat(event.message);
					this.updatePendingMessagesDisplay();
					this.ui.requestRender();
				} else if (event.message.role === "assistant") {
					this.rediscoverToolResultsAfterBudgetChange();
					const swarmThinking = this.session.swarmAssistant;
					this.streamingComponent = new AssistantMessageComponent(
						undefined,
						swarmThinking ? !this.expandSwarmThinking : this.hideThinkingBlock,
						this.getMarkdownThemeWithSettings(),
						this.hiddenThinkingLabel,
						this.outputPad,
						this.getMarkdownTransformers(),
						undefined,
						swarmThinking,
					);
					this.enableStreamingCodePaint(this.streamingComponent);
					this.streamingMessage = event.message;
					this.streamingComponent.updateContent(this.streamingMessage, true);
					this.streamingItemVersion = 1;
					this.streamingItemId = this.nextTranscriptItemId("assistant");
					this.addStreamingTranscriptItem();
					this.ui.requestRender();
				}
				break;

			case "message_update":
				if (this.streamingComponent && event.message.role === "assistant") {
					this.streamingMessage = event.message;
					this.streamingComponent.updateContent(this.streamingMessage, true);
					this.streamingItem?.updateVersion(++this.streamingItemVersion);
					const changedToolUpdates = event.changedToolUpdates;
					if (changedToolUpdates !== undefined) {
						for (const update of changedToolUpdates) {
							this.updateStreamingToolArgs(update.contentIndex, update.generation, update.finalized);
						}
					} else {
						const assistantUpdate = event.assistantMessageEvent;
						if (
							assistantUpdate.type === "toolcall_start" ||
							assistantUpdate.type === "toolcall_delta" ||
							assistantUpdate.type === "toolcall_end"
						) {
							const content = this.streamingMessage.content[assistantUpdate.contentIndex];
							this.updateStreamingToolArgs(
								assistantUpdate.contentIndex,
								content?.type === "toolCall" ? getStreamedToolArgsGeneration(content, assistantUpdate) : undefined,
								assistantUpdate.type === "toolcall_end",
							);
						}
					}
					this.ui.requestRender();
				}
				break;

			case "message_end":
				if (event.message.role === "user") break;
				if (event.message.role === "toolResult" && this.deferredControls?.has(event.message.toolCallId)) {
					const id = event.message.toolCallId;
					this.deferredControls.delete(id);
					if (!this.session.swarmReceipt(event.message)) this.showControlResult(event.message.toolName, id, event.message);
					break;
				}
				// Codex acknowledges successful dispatch after streaming, before done.
				if (event.message.role === "assistant") this.rediscoverToolResultsAfterBudgetChange();
				if (event.message.role === "toolResult" && event.toolResultPresentation) {
					this.attachLiveToolResultPresentation(
						event.message,
						event.toolResultPresentation,
						event.toolResultMessageEndDisposition,
					);
				}
				if (this.streamingComponent && event.message.role === "assistant") {
					this.streamingMessage = event.message;
					this.streamingComponent.updateContent(this.streamingMessage, false);
					this.streamingItem?.updateVersion(++this.streamingItemVersion);

					if (this.streamingMessage.stopReason === "aborted" || this.streamingMessage.stopReason === "error") {
						this.materializeStreamingReadTools(this.streamingMessage);
						this.flushDeferredControls();
						for (const [toolCallId, component] of this.pendingTools.entries()) {
							this.updateTrackedToolResult(component, toolCallId, UNDISPATCHED_TOOL_CALL);
						}
						this.finalizeReadToolGroup();
						this.pendingTools.clear();
						this.clearPendingToolResultDiscoveries();
					} else {
						// Args are now complete - trigger diff computation for edit tools
						this.materializeStreamingReadTools(this.streamingMessage);
						for (const [toolCallId, component] of this.pendingTools.entries()) {
							this.setTrackedToolArgsComplete(component, toolCallId);
						}
						this.maybeShowCacheMissNotice(this.streamingMessage);
					}
					if (this.streamingMessage.stopReason === "error") this.retryCandidate = this.streamingComponent;
					this.streamingItem?.complete();
					this.streamingItem = undefined;
					this.streamingItemId = undefined;
					this.streamingItemVersion = 0;
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
					this.footer.invalidate();
				}
				this.ui.requestRender();
				break;

			case "bash_execution_update":
				// The bash execution callback handles TUI output rendering.
				break;

			case "tool_execution_start": {
				if (!event.parentToolCallId && !this.pendingTools.has(event.toolCallId) && this.session.isSwarmControl?.(event.toolName)) {
					(this.deferredControls ??= new Map()).set(event.toolCallId, event.toolName);
					break;
				}
				if (event.parentToolCallId) {
					const parent = this.pendingTools.get(event.parentToolCallId);
					if (parent instanceof ToolExecutionComponent && parent.startNestedTool(event.toolCallId, event.toolName, event.args)) {
						this.advanceActiveToolVersion(parent); this.ui.requestRender(); break;
					}
				}
				if (event.toolName === "read" && !this.pendingTools.has(event.toolCallId)) {
					this.deferReadExecutionStart(event.toolCallId, event.args);
					break;
				}
				let component = this.pendingTools.get(event.toolCallId);
				if (!component) component = this.createTrackedToolComponent(event.toolName, event.toolCallId, event.args, undefined, false, false);
				this.setTrackedToolArgsComplete(component, event.toolCallId);
				this.markTrackedToolStarted(component, event.toolCallId);
				this.ui.requestRender();
				break;
			}

			case "tool_execution_update": {
				if (event.parentToolCallId) {
					const parent = this.pendingTools.get(event.parentToolCallId);
					if (parent instanceof ToolExecutionComponent && parent.updateNestedTool(event.toolCallId, event.partialResult, true, false)) {
						this.advanceActiveToolVersion(parent); this.ui.requestRender(); break;
					}
				}
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					this.updateTrackedToolResult(component, event.toolCallId, event.partialResult, true, false);
					this.ui.requestRender();
				} else if (this.deferredReadExecutions.has(event.toolCallId)) {
					this.deferReadExecutionResult(event.toolCallId, event.partialResult, true, false, false);
				}
				break;
			}

			case "tool_execution_end": {
				this.markdownLinks?.refresh();
				if (event.isError && this.deferredControls?.delete(event.toolCallId)) {
					this.showControlResult(event.toolName, event.toolCallId, event.result, true);
					break;
				}
				if (event.parentToolCallId) {
					const parent = this.pendingTools.get(event.parentToolCallId);
					if (parent instanceof ToolExecutionComponent && parent.updateNestedTool(event.toolCallId, event.result, false, event.isError)) {
						this.advanceActiveToolVersion(parent); this.ui.requestRender(); break;
					}
				}
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					if (this.updateTrackedToolResult(component, event.toolCallId, event.result, false, event.isError, event.durationMs)) {
						this.trackToolResultPresentationTarget(event.toolCallId, event.result, component);
					}
					this.pendingTools.delete(event.toolCallId);
					this.ui.requestRender();
				} else if (this.deferredReadExecutions.has(event.toolCallId)) {
					this.deferReadExecutionResult(event.toolCallId, event.result, false, event.isError, true, event.durationMs);
				}
				break;
			}

			case "turn_end":
				this.flushDeferredControls();
				this.clearPendingToolResultDiscoveries();
				break;

			case "agent_end":
				this.flushDeferredControls();
				this.finalizeReadToolGroup();
				this.clearDeferredReadArtifacts();
				this.clearPendingToolResultDiscoveries();
				this.streamedToolIds.clear();
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(false);
				}
				this.clearStatusIndicator("working");
				if (this.streamingComponent) {
					this.chatContainer.removeChild(this.streamingComponent);
					this.streamingItem = undefined;
					this.streamingItemId = undefined;
					this.streamingItemVersion = 0;
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
				}
				this.pendingTools.clear();

				this.ui.requestRender();
				return this.flushAgentEndFrames();

			case "agent_settled":
				this.retryCandidate = undefined;
				return;

			case "compaction_start": {
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(true);
				}
				// Keep editor active; submissions are queued during compaction.
				this.autoCompactionEscapeHandler = this.defaultEditor.onEscape;
				this.defaultEditor.onEscape = this.onCompactionEscape;
				this.showStatusIndicator(new CompactionStatusIndicator(this.ui, event.reason));
				this.ui.requestRender();
				break;
			}

			case "compaction_end": {
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(false);
				}
				if (this.autoCompactionEscapeHandler) {
					this.defaultEditor.onEscape = this.autoCompactionEscapeHandler;
					this.autoCompactionEscapeHandler = undefined;
				}
				this.clearStatusIndicator("compaction");
				if (event.aborted) {
					this.showStatus(event.reason === "manual" ? "Compaction cancelled" : "Auto-compaction cancelled");
				} else if (event.result) {
					this.clearToolResultDiscoveriesAfterCanonicalHistoryReplacement();
					this.addMessageToChat(
						createCompactionSummaryMessage(
							event.result.summary,
							event.result.tokensBefore,
							new Date().toISOString(),
						),
					);
					this.footer.invalidate();
				} else if (event.errorMessage) {
					if (event.reason === "manual") {
						this.showError(event.errorMessage);
					} else {
						this.chatContainer.addChild(new Spacer(1));
						this.chatContainer.addChild(new Text(theme.fg("error", event.errorMessage), 1, 0));
					}
				}
				this.ui.requestRender();
				if (event.aborted || event.errorMessage) break;
				if (event.willRetry) return this.flushCompactionQueue({ willRetry: true });
				this.observeLifecyclePromise(this.flushCompactionQueue());
				break;
			}

			case "auto_retry_start": {
				// Set up escape to abort retry
				this.retryEscapeHandler = this.defaultEditor.onEscape;
				this.defaultEditor.onEscape = this.onRetryEscape;
				this.showStatusIndicator(
					new RetryStatusIndicator(this.ui, event.attempt, event.maxAttempts, event.delayMs, event.errorMessage),
				);
				this.ui.requestRender();
				break;
			}

			case "auto_retry_end": {
				// Restore escape handler
				if (this.retryEscapeHandler) {
					this.defaultEditor.onEscape = this.retryEscapeHandler;
					this.retryEscapeHandler = undefined;
				}
				this.clearStatusIndicator("retry");
				// Show error only on final failure (success shows normal response)
				if (event.cancelled) {
					// In-flight cancellation already has a terminal assistant row.
					if (event.finalError) this.showStatus(event.finalError);
				} else if (!event.success) {
					this.collapseRetryError();
					this.showError(`Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`);
				}
				this.ui.requestRender();
				break;
			}

			case "summarization_retry_scheduled": {
				this.showError(event.errorMessage);
				this.showStatusIndicator(
					new RetryStatusIndicator(this.ui, event.attempt, event.maxAttempts, event.delayMs),
				);
				this.ui.requestRender();
				break;
			}

			case "summarization_retry_attempt_start": {
				this.clearStatusIndicator("retry");
				if (event.source === "branchSummary") {
					this.showStatusIndicator(new BranchSummaryStatusIndicator(this.ui));
				} else {
					this.showStatusIndicator(new CompactionStatusIndicator(this.ui, event.reason));
				}
				this.ui.requestRender();
				break;
			}

			case "summarization_retry_finished": {
				this.clearStatusIndicator("retry");
				this.ui.requestRender();
				break;
			}
		}
	}

	private async initializeAndHandleEvent(event: AgentSessionEvent): Promise<void> {
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		if (!(await this.init()) || !this.isRunLifecycleCurrent(lifecycleGeneration)) return;
		await this.handleEvent(event);
	}

	private async flushAgentEndFrames(): Promise<void> {
		try {
			await this.ui.flushTerminalFrames();
		} catch {
			// The TUI owns terminal write failures and stops itself. Do not turn a
			// display failure into an agent/provider failure at the final boundary.
		}
	}

	private finalizeReadToolGroup(): void {
		if (!this.lastReadToolGroup) return;
		this.lastReadToolGroup.finalize();
		this.completeTrackedToolIfReady(this.lastReadToolGroup);
		this.lastReadToolGroup = undefined;
	}

	private replaceDeferredReadPlaceholder(
		toolCallId: string,
		placeholder: Container | undefined,
		component: ToolExecutionComponent | ReadToolGroupComponent,
	): void {
		if (!placeholder) return;
		const mounted = replaceToolPlaceholder(this.chatContainer.children, placeholder, component);
		this.chatContainer.notifyChildrenChanged();
		this.retainActiveToolComponent(component, toolCallId, mounted);
		this.deferredReadPlaceholders.delete(toolCallId);
	}

	private deferReadExecutionStart(toolCallId: string, args: any): void {
		const existing = this.deferredReadExecutions.get(toolCallId);
		if (existing) {
			existing.args = args;
			existing.started = true;
			return;
		}
		this.deferredReadExecutions.set(toolCallId, {
			args,
			started: true,
			resultIsError: false,
			durationMs: undefined,
		});
	}

	private deferReadExecutionResult(
		toolCallId: string,
		result: any,
		isPartial: boolean,
		isError: boolean,
		ended: boolean,
		durationMs?: number,
	): void {
		const deferred = this.deferredReadExecutions.get(toolCallId);
		if (!deferred) return;
		deferred.result = result;
		deferred.resultIsError = isError;
		deferred.durationMs = isPartial ? undefined : durationMs;
		deferred.isPartial = isPartial;
		deferred.ended = ended;
	}

	private replayDeferredReadExecution(toolCallId: string, component: ToolExecutionComponent | ReadToolGroupComponent): void {
		const deferred = this.deferredReadExecutions.get(toolCallId);
		if (!deferred) return;
		if (deferred.started) {
			this.setTrackedToolArgsComplete(component, toolCallId);
			this.markTrackedToolStarted(component, toolCallId);
		}
		if (deferred.result) {
			this.updateTrackedToolResult(
				component,
				toolCallId,
				deferred.result,
				deferred.isPartial ?? false,
				deferred.resultIsError,
				deferred.durationMs,
			);
			if (deferred.ended) this.trackToolResultPresentationTarget(toolCallId, deferred.result, component);
		}
		this.deferredReadExecutions.delete(toolCallId);
	}

	private materializeStreamingReadTools(message: AssistantMessage): void {
		for (const content of message.content) {
			if (content.type === "toolCall" && !this.pendingTools.has(content.id) && !this.deferredControls?.has(content.id) &&
				this.session.isSwarmControl?.(content.name)) (this.deferredControls ??= new Map()).set(content.id, content.name);
			const deferredExecution = content.type === "toolCall" ? this.deferredReadExecutions.get(content.id) : undefined;
			const disposition = getReadGroupingDisposition(content, deferredExecution?.started === true);
			if (disposition === "boundary") {
				this.finalizeReadToolGroup();
				if (content.type === "toolCall" && content.name === "read" && !this.pendingTools.has(content.id)) {
					const component = this.createTrackedToolComponent(content.name, content.id, content.arguments, this.deferredReadPlaceholders.get(content.id));
					this.replayDeferredReadExecution(content.id, component);
				}
			} else if (disposition === "group-read" && content.type === "toolCall" && !this.pendingTools.has(content.id)) {
				const component = this.createTrackedToolComponent(content.name, content.id, content.arguments, this.deferredReadPlaceholders.get(content.id), true);
				this.replayDeferredReadExecution(content.id, component);
			}
		}
		this.clearDeferredReadArtifacts();
	}

	private clearDeferredReadArtifacts(): void {
		for (const placeholder of this.deferredReadPlaceholders.values()) this.chatContainer.removeChild(placeholder);
		this.deferredReadPlaceholders.clear();
		this.deferredReadExecutions.clear();
		this.streamedToolIds.clear();
	}

	private createTrackedToolComponent(
		toolName: string,
		toolCallId: string,
		args: any,
		placeholder?: Container,
		allowReadGrouping = false,
		applyBoundary = true,
	): ToolExecutionComponent | ReadToolGroupComponent {
		let component: ToolExecutionComponent | ReadToolGroupComponent;
		const renderers = this.getResolvedToolRenderers(toolName);
		if (allowReadGrouping && toolName === "read" && renderers === this.session.getToolDefinition(toolName) && isGroupableReadCall(args)) {
			if (!this.lastReadToolGroup?.canAccept(args)) {
				this.finalizeReadToolGroup();
				this.lastReadToolGroup = new ReadToolGroupComponent(
					this.settingsManager.getShowImages(),
					this.settingsManager.getImageWidthCells(),
					this.invalidateRetainedReadGroupVisual,
					this.outputPad,
				);
				this.lastReadToolGroup.setExpanded(this.toolOutputExpanded);
				if (!placeholder) this.retainActiveToolComponent(this.lastReadToolGroup, toolCallId);
			}
			component = this.lastReadToolGroup;
			component.updateArgs(toolCallId, args);
		} else {
			if (applyBoundary) this.finalizeReadToolGroup();
			component = this.createToolExecutionComponent(toolName, toolCallId, args, renderers);
			component.setExpanded(this.toolOutputExpanded);
			if (!placeholder && !component.isTaskControl) this.retainActiveToolComponent(component, toolCallId);
		}
		this.replaceDeferredReadPlaceholder(toolCallId, placeholder, component);
		this.pendingTools.set(toolCallId, component);
		return component;
	}

	private createToolExecutionComponent(toolName: string, toolCallId: string, args: any, renderers: ToolRenderers | undefined): ToolExecutionComponent {
		return new ToolExecutionComponent(
			toolName,
			toolCallId,
			args,
			{
				showImages: this.settingsManager.getShowImages(),
				imageWidthCells: this.settingsManager.getImageWidthCells(),
				rendererOverride: renderers !== this.session.getToolDefinition(toolName),
				onVisualInvalidate: this.invalidateRetainedToolVisual,
				outputPad: this.outputPad,
			},
			renderers,
			this.ui,
			this.sessionManager.getCwd(),
		);
	}

	private updateTrackedToolArgs(
		component: ToolExecutionComponent | ReadToolGroupComponent,
		toolCallId: string,
		args: any,
		generation?: string | number,
		ownership?: StreamedToolArgumentOwnership,
		finalized = false,
	): boolean {
		const changed = component instanceof ReadToolGroupComponent
			? component.updateArgs(toolCallId, args)
			: component.updateArgs(args, generation, ownership, finalized);
		if (changed) this.advanceActiveToolVersion(component);
		return changed;
	}

	private showControlResult(name: string, id: string, result: unknown, isError?: boolean): void {
		const component = this.createTrackedToolComponent(name, id, EMPTY_CONTROL_ARGS, undefined, false, false);
		this.setTrackedToolArgsComplete(component, id);
		this.updateTrackedToolResult(component, id, result, false, isError);
		this.pendingTools.delete(id);
		this.ui.requestRender();
	}

	private flushDeferredControls(): void {
		if (!this.deferredControls) return;
		for (const [id, name] of this.deferredControls) this.showControlResult(name, id, UNDISPATCHED_TOOL_CALL);
		this.deferredControls = undefined;
	}

	private updateStreamingToolArgs(
		contentIndex: number,
		generation: string | number | undefined,
		finalized: boolean,
	): void {
		const content = this.streamingMessage?.content[contentIndex];
		if (content?.type !== "toolCall") return;
		let component = this.pendingTools.get(content.id);
		if (!component && this.deferredControls?.get(content.id) === content.name) return;
		if (!component && this.session.isSwarmControl?.(content.name)) {
			(this.deferredControls ??= new Map()).set(content.id, content.name);
			return;
		}
		if (!component) this.deferredControls?.delete(content.id);
		const firstStreamingAppearance = !this.streamedToolIds.has(content.id);
		this.streamedToolIds.add(content.id);
		if (component && firstStreamingAppearance && content.name !== "read" && !(component instanceof ToolExecutionComponent && component.isTaskControl)) {
			const placeholder = new Container();
			this.chatContainer.addChild(placeholder);
			this.replaceDeferredReadPlaceholder(content.id, placeholder, component);
		}
		if (!component) {
			if (content.name === "read") {
				if (!this.deferredReadPlaceholders.has(content.id)) {
					const placeholder = new Container();
					this.deferredReadPlaceholders.set(content.id, placeholder);
					this.chatContainer.addChild(placeholder);
				}
			} else {
				component = this.createTrackedToolComponent(content.name, content.id, content.arguments, undefined, false, false);
			}
		}
		if (!component) return;
		const toolArgumentOwnership = typeof this.streamingMessage?.api === "string"
			? getStreamedToolArgumentOwnership(this.streamingMessage.api)
			: undefined;
		this.updateTrackedToolArgs(
			component,
			content.id,
			content.arguments,
			generation,
			toolArgumentOwnership,
			finalized,
		);
	}

	private markTrackedToolStarted(component: ToolExecutionComponent | ReadToolGroupComponent, toolCallId: string): void {
		if (component instanceof ReadToolGroupComponent) component.markExecutionStarted(toolCallId);
		else component.markExecutionStarted();
		this.advanceActiveToolVersion(component);
	}

	private setTrackedToolArgsComplete(component: ToolExecutionComponent | ReadToolGroupComponent, toolCallId: string): void {
		if (component instanceof ReadToolGroupComponent) component.setArgsComplete(toolCallId);
		else component.setArgsComplete();
		this.advanceActiveToolVersion(component);
	}

	/** Returns whether the result still has a presentation target in the transcript. */
	private updateTrackedToolResult(
		component: ToolExecutionComponent | ReadToolGroupComponent,
		toolCallId: string,
		result: any,
		isPartial = false,
		isError = result?.isError === true,
		durationMs: number | undefined = result?.durationMs,
	): boolean {
		if (component instanceof ReadToolGroupComponent) component.updateResult(toolCallId, result, isPartial, isError);
		else {
			if (component.isTaskControl && (isError || result === UNDISPATCHED_TOOL_CALL)) this.retainActiveToolComponent(component, toolCallId);
			component.updateResult(result, isPartial, isError, durationMs);
			if (!isPartial && component.isModelOnlyTask) {
				if (this.chatContainer.getRetainedItem(component)) this.chatContainer.removeChild(component);
				return false;
			}
		}
		this.advanceActiveToolVersion(component);
		if (!isPartial) this.completeTrackedToolIfReady(component);
		return true;
	}

	private updateToolResultDiscoveryHighWaterMarks(): void {
		const pending = this.pendingToolResultDiscoveries?.size ?? 0;
		const attached = this.attachedToolResultDiscoveries?.size ?? 0;
		if (pending > this.toolResultDiscoveryPendingHighWaterMark) {
			this.toolResultDiscoveryPendingHighWaterMark = pending;
		}
		if (attached > this.toolResultDiscoveryAttachedHighWaterMark) {
			this.toolResultDiscoveryAttachedHighWaterMark = attached;
		}
		const total = pending + attached;
		if (total > this.toolResultDiscoveryTotalHighWaterMark) {
			this.toolResultDiscoveryTotalHighWaterMark = total;
		}
	}

	private evictOldestAttachedToolResultDiscovery(
		entries: Map<string, ToolResultDiscoveryRegistration>,
	): void {
		for (const [toolCallId, registration] of entries) {
			registration.component.clearToolResultPresentation(toolCallId, registration.identity);
			this.chatContainer.invalidateRetainedChild(registration.component);
			entries.delete(toolCallId);
			this.toolResultDiscoveryAttachedCapacityEvictions++;
			return;
		}
	}

	private createToolResultDiscoveryRegistration(
		component: ToolExecutionComponent | ReadToolGroupComponent,
		sourceContent: readonly unknown[],
	): ToolResultDiscoveryRegistration {
		this.toolResultDiscoveryRegistrationObjectsCreated++;
		return {
			component,
			sourceContent,
			generation: this.tuiLifecycleGeneration,
			identity: undefined,
			ambiguous: false,
		};
	}

	private addPendingToolResultDiscovery(
		toolCallId: string,
		registration: ToolResultDiscoveryRegistration,
	): void {
		let entries = this.pendingToolResultDiscoveries;
		if (!entries) {
			entries = new Map();
			this.pendingToolResultDiscoveries = entries;
			this.toolResultDiscoveryPendingMapsCreated++;
		}
		entries.set(toolCallId, registration);
		this.updateToolResultDiscoveryHighWaterMarks();
	}

	private releasePendingToolResultDiscovery(
		toolCallId: string,
		registration: ToolResultDiscoveryRegistration,
	): boolean {
		const entries = this.pendingToolResultDiscoveries;
		if (!entries || entries.get(toolCallId) !== registration) return false;
		entries.delete(toolCallId);
		this.toolResultDiscoveryPendingCompletionReleases++;
		return true;
	}

	private removePendingToolResultDiscoveryForAmbiguity(
		toolCallId: string,
		registration: ToolResultDiscoveryRegistration,
	): boolean {
		const entries = this.pendingToolResultDiscoveries;
		if (!entries || entries.get(toolCallId) !== registration) return false;
		entries.delete(toolCallId);
		this.toolResultDiscoveryAmbiguityRemovals++;
		return true;
	}

	private removeAttachedToolResultDiscoveryForAmbiguity(toolCallId: string): void {
		const entries = this.attachedToolResultDiscoveries;
		const registration = entries?.get(toolCallId);
		if (!entries || !registration) return;
		registration.component.clearToolResultPresentation(toolCallId, registration.identity);
		this.chatContainer.invalidateRetainedChild(registration.component);
		entries.delete(toolCallId);
		this.toolResultDiscoveryAmbiguityRemovals++;
	}

	private addAttachedToolResultDiscovery(
		toolCallId: string,
		registration: ToolResultDiscoveryRegistration,
	): void {
		let entries = this.attachedToolResultDiscoveries;
		if (!entries) {
			entries = new Map();
			this.attachedToolResultDiscoveries = entries;
			this.toolResultDiscoveryAttachedMapsCreated++;
		}
		while (entries.size >= MAX_TOOL_RESULT_DISCOVERIES) {
			this.evictOldestAttachedToolResultDiscovery(entries);
		}
		entries.set(toolCallId, registration);
		this.toolResultDiscoveryRegistrationsAttached++;
		this.updateToolResultDiscoveryHighWaterMarks();
	}

	private trackToolResultPresentationTarget(
		toolCallId: string,
		result: { content?: unknown },
		component: ToolExecutionComponent | ReadToolGroupComponent,
	): void {
		if (
			!this.session.toolResultPresentationEnabled ||
			!Array.isArray(result.content)
		) return;
		let ambiguous = false;
		const pendingEntries = this.pendingToolResultDiscoveries;
		const existingPending = pendingEntries?.get(toolCallId);
		if (pendingEntries && existingPending) {
			pendingEntries.delete(toolCallId);
			this.toolResultDiscoveryAmbiguityRemovals++;
			ambiguous = true;
		}
		if (this.attachedToolResultDiscoveries?.has(toolCallId)) ambiguous = true;
		const registration = this.createToolResultDiscoveryRegistration(component, result.content);
		registration.ambiguous = ambiguous;
		this.addPendingToolResultDiscovery(toolCallId, registration);
	}

	private attachToolResultPresentation(
		message: Extract<AgentMessage, { role: "toolResult" }>,
		registration: ToolResultDiscoveryRegistration,
		presentation: ToolResultPresentation,
	): boolean {
		if (
			registration.ambiguous === true ||
			registration.generation !== this.tuiLifecycleGeneration
		) return false;
		const identity = registration.component.setToolResultPresentation(message.toolCallId, presentation);
		if (!identity) return false;
		this.chatContainer.invalidateRetainedChild(registration.component);
		const entries = this.attachedToolResultDiscoveries;
		if (entries) for (const [candidateToolCallId, duplicate] of entries) {
			if (candidateToolCallId === message.toolCallId || duplicate.identity !== identity) continue;
			duplicate.component.clearToolResultPresentation(candidateToolCallId, identity);
			registration.component.clearToolResultPresentation(message.toolCallId, identity);
			this.chatContainer.invalidateRetainedChild(duplicate.component);
			this.chatContainer.invalidateRetainedChild(registration.component);
			entries.delete(candidateToolCallId);
			this.toolResultDiscoveryAmbiguityRemovals++;
			return false;
		}
		registration.identity = identity;
		return true;
	}

	private attachLiveToolResultPresentation(
		message: Extract<AgentMessage, { role: "toolResult" }>,
		presentation: ToolResultPresentation,
		disposition: Extract<AgentSessionEvent, { type: "message_end" }>["toolResultMessageEndDisposition"],
	): void {
		const entries = this.pendingToolResultDiscoveries;
		const registration = entries?.get(message.toolCallId);
		if (!entries || !registration) return;
		const sourceStatus = this.session.getToolResultPresentationSourceStatusForUi(message, registration.sourceContent);
		if (sourceStatus === "stale") return;
		if (sourceStatus === "ambiguous") {
			this.removePendingToolResultDiscoveryForAmbiguity(message.toolCallId, registration);
			this.removeAttachedToolResultDiscoveryForAmbiguity(message.toolCallId);
			return;
		}
		if (registration.ambiguous === true || registration.generation !== this.tuiLifecycleGeneration) {
			this.releasePendingToolResultDiscovery(message.toolCallId, registration);
			return;
		}
		const canonicalPayloadRefreshRequired = disposition !== "none";
		if (canonicalPayloadRefreshRequired) {
			if (!this.updateTrackedToolResult(registration.component, message.toolCallId, message, false, message.isError)) {
				this.releasePendingToolResultDiscovery(message.toolCallId, registration);
				return;
			}
			this.toolResultDiscoveryCanonicalPayloadRefreshes++;
			if (disposition === "host-finalized") {
				this.toolResultDiscoveryCanonicalPayloadHostFinalizationRefreshes++;
			} else if (disposition === "replacement-returned") {
				this.toolResultDiscoveryCanonicalPayloadReplacementRefreshes++;
			} else {
				this.toolResultDiscoveryCanonicalPayloadConservativeHandlerRefreshes++;
			}
		} else {
			this.toolResultDiscoveryCanonicalPayloadRefreshSkips++;
		}
		if (presentation.version !== 2) {
			if (canonicalPayloadRefreshRequired) {
				this.chatContainer.invalidateRetainedChild(registration.component);
				this.toolResultDiscoveryCanonicalV1RetainedInvalidations++;
			}
			this.releasePendingToolResultDiscovery(message.toolCallId, registration);
			return;
		}
		if (!this.attachToolResultPresentation(message, registration, presentation)) {
			this.releasePendingToolResultDiscovery(message.toolCallId, registration);
			return;
		}
		if (!this.releasePendingToolResultDiscovery(message.toolCallId, registration)) {
			registration.component.detachToolResultPresentation(message.toolCallId, registration.identity);
			return;
		}
		this.addAttachedToolResultDiscovery(message.toolCallId, registration);
	}

	private clearPendingToolResultDiscoveries(): void {
		const entries = this.pendingToolResultDiscoveries;
		if (!entries) return;
		this.toolResultDiscoveryPendingTeardownReleases += entries.size;
		entries.clear();
		this.pendingToolResultDiscoveries = undefined;
	}

	private clearAttachedToolResultDiscoveries(): void {
		const entries = this.attachedToolResultDiscoveries;
		if (!entries) return;
		for (const [toolCallId, registration] of entries) {
			registration.component.detachToolResultPresentation(toolCallId, registration.identity);
			this.toolResultDiscoveryAttachedTeardownReleases++;
		}
		entries.clear();
		this.attachedToolResultDiscoveries = undefined;
	}

	private clearToolResultDiscoveriesAfterCanonicalHistoryReplacement(): void {
		this.clearPendingToolResultDiscoveries();
		const entries = this.attachedToolResultDiscoveries;
		if (!entries) return;
		const affectedComponents = new Set<ToolExecutionComponent | ReadToolGroupComponent>();
		for (const [toolCallId, registration] of entries) {
			this.toolResultDiscoveryCanonicalHistoryResetReleases++;
			if (
				registration.component.detachToolResultPresentation(toolCallId, registration.identity) ||
				registration.component.detachToolResultPresentation(toolCallId)
			) {
				affectedComponents.add(registration.component);
			}
		}
		entries.clear();
		this.attachedToolResultDiscoveries = undefined;
		for (const component of affectedComponents) {
			component.refreshToolResultPresentationView();
			this.chatContainer.invalidateRetainedChild(component);
			this.toolResultDiscoveryCanonicalHistoryResetUniqueComponentRefreshes++;
		}
		affectedComponents.clear();
	}

	private clearToolResultDiscoveries(): void {
		this.clearPendingToolResultDiscoveries();
		this.clearAttachedToolResultDiscoveries();
	}

	/** One deferred cold refresh after an explicit budget change and successful
	 * provider dispatch. It updates matching retained leaves, never replays the
	 * transcript or runs from provider deltas/progress/render/layout. */
	private rediscoverToolResultsAfterBudgetChange(): void {
		const generation = this.session.toolResultBudgetGeneration;
		if (this.toolResultBudgetUiGeneration === generation) return;
		const rediscovery = this.session.toolResultBudgetRediscoveryState;
		if (rediscovery === "waiting") return;
		this.clearToolResultDiscoveriesAfterCanonicalHistoryReplacement();
		this.toolResultBudgetUiGeneration = generation;
		if (rediscovery !== "ready") return;
		const presentations = new Map<Extract<AgentMessage, { role: "toolResult" }>, ToolResultPresentation>();
		this.toolResultBudgetRediscoveryPasses++;
		try {
			this.session.collectRecentToolResultPresentationsForUi(presentations, MAX_TOOL_RESULT_DISCOVERIES, true);
			for (const component of this.chatContainer.children) {
				if (presentations.size === 0) break;
				if (!(component instanceof ToolExecutionComponent) && !(component instanceof ReadToolGroupComponent)) continue;
				for (const [message, presentation] of presentations) {
					this.toolResultBudgetRediscoveryComponentProbes++;
					if (!component.hasToolResultSourceForUi(message.toolCallId, message.content)) continue;
					const registration = this.createToolResultDiscoveryRegistration(component, message.content);
					if (this.attachToolResultPresentation(message, registration, presentation)) this.addAttachedToolResultDiscovery(message.toolCallId, registration);
					presentations.delete(message);
				}
			}
		} finally { presentations.clear(); }
	}

	/** Low-frequency lifecycle diagnostics for tests and allocation evidence. */
	getToolResultDiscoveryLifecycleCounts(): {
		entries: number;
		attached: number;
		pending: number;
		registrationObjectsCreated: number;
		registrationsAttached: number;
		registrationsHighWaterMark: number;
		registrationsEvicted: number;
		registrationsTeardownReleased: number;
		pendingEntries: number;
		attachedEntries: number;
		totalEntries: number;
		pendingHighWaterMark: number;
		attachedHighWaterMark: number;
		totalHighWaterMark: number;
		attachedCapacityEvictions: number;
		ambiguityRemovals: number;
		pendingCompletionReleases: number;
		pendingTeardownReleases: number;
		attachedTeardownReleases: number;
		pendingMapsCreated: number;
		attachedMapsCreated: number;
		canonicalV1RetainedInvalidations: number;
		canonicalHistoryResetReleases: number;
		canonicalHistoryResetRegistrationReleases: number;
		canonicalHistoryResetUniqueComponentRefreshes: number;
		canonicalPayloadRefreshes: number;
		canonicalPayloadRefreshSkips: number;
		canonicalPayloadConservativeHandlerRefreshes: number;
		canonicalPayloadReplacementRefreshes: number;
		canonicalPayloadHostFinalizationRefreshes: number;
		historyMessagesVisited: number;
		presentationCandidatesEvaluated: number;
		actualV2Discoveries: number;
		canonicalLookupProbes: number;
		sourceScans: number;
		liveCanonicalIndexBuildProbes: number;
		liveCanonicalIndexAppendProbes: number;
		liveCanonicalLookupProbes: number;
		liveCanonicalIndexRebuilds: number;
		liveCanonicalIndexEntries: number;
		liveCanonicalIndexOverflowed: boolean;
	} {
		const attached = this.attachedToolResultDiscoveries?.size ?? 0;
		const pending = this.pendingToolResultDiscoveries?.size ?? 0;
		const total = attached + pending;
		const teardownReleased =
			this.toolResultDiscoveryPendingTeardownReleases +
			this.toolResultDiscoveryAttachedTeardownReleases;
		return {
			entries: total,
			attached,
			pending,
			registrationObjectsCreated: this.toolResultDiscoveryRegistrationObjectsCreated,
			registrationsAttached: this.toolResultDiscoveryRegistrationsAttached,
			registrationsHighWaterMark: this.toolResultDiscoveryTotalHighWaterMark,
			registrationsEvicted: this.toolResultDiscoveryAttachedCapacityEvictions,
			registrationsTeardownReleased: teardownReleased,
			pendingEntries: pending,
			attachedEntries: attached,
			totalEntries: total,
			pendingHighWaterMark: this.toolResultDiscoveryPendingHighWaterMark,
			attachedHighWaterMark: this.toolResultDiscoveryAttachedHighWaterMark,
			totalHighWaterMark: this.toolResultDiscoveryTotalHighWaterMark,
			attachedCapacityEvictions: this.toolResultDiscoveryAttachedCapacityEvictions,
			ambiguityRemovals: this.toolResultDiscoveryAmbiguityRemovals,
			pendingCompletionReleases: this.toolResultDiscoveryPendingCompletionReleases,
			pendingTeardownReleases: this.toolResultDiscoveryPendingTeardownReleases,
			attachedTeardownReleases: this.toolResultDiscoveryAttachedTeardownReleases,
			pendingMapsCreated: this.toolResultDiscoveryPendingMapsCreated,
			attachedMapsCreated: this.toolResultDiscoveryAttachedMapsCreated,
			canonicalV1RetainedInvalidations: this.toolResultDiscoveryCanonicalV1RetainedInvalidations,
			canonicalHistoryResetReleases: this.toolResultDiscoveryCanonicalHistoryResetReleases,
			canonicalHistoryResetRegistrationReleases: this.toolResultDiscoveryCanonicalHistoryResetReleases,
			canonicalHistoryResetUniqueComponentRefreshes:
				this.toolResultDiscoveryCanonicalHistoryResetUniqueComponentRefreshes,
			canonicalPayloadRefreshes: this.toolResultDiscoveryCanonicalPayloadRefreshes,
			canonicalPayloadRefreshSkips: this.toolResultDiscoveryCanonicalPayloadRefreshSkips,
			canonicalPayloadConservativeHandlerRefreshes:
				this.toolResultDiscoveryCanonicalPayloadConservativeHandlerRefreshes,
			canonicalPayloadReplacementRefreshes: this.toolResultDiscoveryCanonicalPayloadReplacementRefreshes,
			canonicalPayloadHostFinalizationRefreshes: this.toolResultDiscoveryCanonicalPayloadHostFinalizationRefreshes,
			...this.session.getToolResultPresentationUiRebuildCounts(),
		};
	}

	private retainActiveToolComponent(component: ToolExecutionComponent | ReadToolGroupComponent, toolCallId: string, mounted = false): void {
		if (this.chatContainer.getRetainedItem(component)) return;
		const options = { id: this.nextTranscriptItemId(`tool:${toolCallId}`), version: 0, completed: false } as const;
		if (mounted) this.chatContainer.retainChild(component, options);
		else this.chatContainer.addRetainedChild(component, options);
	}

	private advanceActiveToolVersion(component: ToolExecutionComponent | ReadToolGroupComponent): void {
		const item = this.chatContainer.getRetainedItem(component);
		if (item && !item.completed) item.advanceVersion();
	}

	private completeTrackedToolIfReady(component: ToolExecutionComponent | ReadToolGroupComponent): void {
		if (component instanceof ReadToolGroupComponent && !component.canFreezeRender()) return;
		const item = this.chatContainer.getRetainedItem(component);
		if (item && !item.completed) item.complete();
	}

	/**
	 * Show a status message in the chat.
	 *
	 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
	 * we update the previous status line instead of appending new ones to avoid log spam.
	 */
	private showStatus(message: string): void {
		const children = this.chatContainer.children;
		const last = children.length > 0 ? children[children.length - 1] : undefined;
		const secondLast = children.length > 1 ? children[children.length - 2] : undefined;

		if (last && secondLast && last === this.lastStatusText && secondLast === this.lastStatusSpacer) {
			this.lastStatusText.setText(theme.fg("dim", message));
			this.chatContainer.invalidateViewportChild(this.lastStatusText);
			this.ui.requestRender();
			return;
		}

		const spacer = new Spacer(1);
		const text = new Text(theme.fg("dim", message), 1, 0);
		this.chatContainer.addChild(spacer);
		this.chatContainer.addChild(text);
		this.lastStatusSpacer = spacer;
		this.lastStatusText = text;
		this.ui.requestRender();
	}

	private addCustomEntryToChat(entry: Extract<SessionEntry, { type: "custom" }>): void {
		if (entry.customType === IMAGE_VISION_RESULT_TYPE) {
			const result = entry.data as Partial<ImageVisionResult>;
			if (typeof result.description === "string" && typeof result.submissionId === "string") {
				this.chatContainer.addChild(new OutputText(`辅助视觉结果（派生） · ${attachmentLabel(result.model ?? "")} · 提交 ${attachmentLabel(result.submissionId)}\n${attachmentDescription(result.description)}`, this.outputPad, 0));
			}
			return;
		}
		const renderer = this.session.extensionRunner.getEntryRenderer(entry.customType);
		if (!renderer) {
			return;
		}
		const component = new CustomEntryComponent(entry, renderer, this.outputPad);
		component.setExpanded(this.toolOutputExpanded);
		if (!component.hasContent()) {
			return;
		}

		if (this.streamingComponent) {
			const streamingIndex = this.chatContainer.children.indexOf(this.streamingComponent);
			if (streamingIndex >= 0) {
				this.chatContainer.children.splice(streamingIndex, 0, component);
				this.chatContainer.notifyChildrenChanged();
				return;
			}
		}

		this.chatContainer.addChild(component);
	}

	private collapseRetryError(): void {
		const component = this.retryCandidate;
		this.retryCandidate = undefined;
		if (component && this.chatContainer.invalidateRetainedChild(component)) component.markRetried();
	}

	private addMessageToChat(message: AgentMessage, options?: { populateHistory?: boolean }, swarmThinking = false, retried = false): void {
		switch (message.role) {
			case "bashExecution": {
				const component = new BashExecutionComponent(message.command, this.ui, message.excludeFromContext, this.outputPad);
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(
					message.exitCode,
					message.cancelled,
					message.truncated ? ({ truncated: true } as TruncationResult) : undefined,
					message.fullOutputPath,
				);
				this.chatContainer.addChild(component);
				break;
			}
			case "custom": {
				// Older sessions persisted automatic task reports with display=true.
				if (message.display && !isTaskCompletion(message.customType)) {
					const renderer = this.session.extensionRunner.getMessageRenderer(message.customType);
					const component = new CustomMessageComponent(
						message,
						renderer,
						this.getMarkdownThemeWithSettings(),
						this.outputPad,
					);
					component.setExpanded(this.toolOutputExpanded);
					this.chatContainer.addChild(component);
				}
				break;
			}
			case "compactionSummary": {
				this.chatContainer.addChild(new Spacer(1));
				const component = new CompactionSummaryMessageComponent(message, this.getMarkdownThemeWithSettings(), this.outputPad);
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
				break;
			}
			case "branchSummary": {
				this.chatContainer.addChild(new Spacer(1));
				const component = new BranchSummaryMessageComponent(message, this.getMarkdownThemeWithSettings(), this.outputPad);
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
				break;
			}
			case "user": {
				let textContent = "", audioLabel = "";
				if (typeof message.content === "string") textContent = message.content;
				else for (const part of message.content) {
					if (part.type === "text") textContent += part.text;
					else if (part.type === "audio") audioLabel += "\n[音频 · " + attachmentLabel(part.source ?? "WAV") + " · 已提交]";
				}
				const promptText = textContent;
				textContent += audioLabel;
				const submission = (message as AttachmentMessage).imageSubmission;
				if (submission) for (let i = 0; i < submission.attachments.length; i++) {
					let available = false, index = 0;
					if (typeof message.content !== "string") for (const part of message.content) if (part.type === "image") { if (index++ === submission.attachments[i].contentIndex) available = Boolean(part.data); }
					textContent += `\n[图片 ${i + 1} · ${attachmentLabel(submission.attachments[i].name)} · ${available ? "已提交" : "源图片不可用"}]`;
				}
				if (textContent) {
					if (this.chatContainer.children.length > 0) {
						this.chatContainer.addChild(new Spacer(1));
					}
					const skillBlock = parseSkillBlock(textContent);
					if (skillBlock) {
						// Render skill block (collapsible)
						const component = new SkillInvocationMessageComponent(
							skillBlock,
							this.getMarkdownThemeWithSettings(),
							this.outputPad,
						);
						component.setExpanded(this.toolOutputExpanded);
						this.chatContainer.addChild(component);
						// Render user message separately if present
						if (skillBlock.userMessage) {
							this.chatContainer.addChild(new Spacer(1));
							const userComponent = new UserMessageComponent(
								skillBlock.userMessage,
								this.getMarkdownThemeWithSettings(),
								this.outputPad,
								this.getMarkdownTransformers(),
							);
							this.addCompletedTranscriptItem(userComponent, "user");
						}
					} else {
						const userComponent = new UserMessageComponent(
							textContent,
							this.getMarkdownThemeWithSettings(),
							this.outputPad,
							this.getMarkdownTransformers(),
						);
						this.addCompletedTranscriptItem(userComponent, "user");
					}
					if (options?.populateHistory) {
						this.editor.addToHistory?.(audioLabel ? promptText : textContent);
					}
				}
				break;
			}
			case "assistant": {
				const assistantComponent = new AssistantMessageComponent(
					message,
					swarmThinking ? !this.expandSwarmThinking : this.hideThinkingBlock,
					this.getMarkdownThemeWithSettings(),
					this.hiddenThinkingLabel,
					this.outputPad,
					this.getMarkdownTransformers(),
					undefined,
					swarmThinking,
				);
				if (retried) assistantComponent.markRetried();
				this.addCompletedTranscriptItem(assistantComponent, "assistant");
				break;
			}
			case "toolResult": {
				// Tool results are rendered inline with tool calls, handled separately
				break;
			}
			default: {
				const _exhaustive: never = message;
			}
		}
	}

	private nextTranscriptItemId(kind: "user" | "assistant" | `tool:${string}`): string {
		return `${kind}:${this.nextTranscriptItemNumber++}`;
	}

	private addCompletedTranscriptItem(component: Component, kind: "user" | "assistant"): RetainedItem {
		return this.chatContainer.addRetainedChild(component, {
			id: this.nextTranscriptItemId(kind),
			version: 1,
			completed: true,
		});
	}

	private async closeCodePaintQueue(): Promise<void> {
		const queue = this.codePaintQueue;
		this.codePaintQueue = undefined;
		await queue?.close();
	}

	private enableStreamingCodePaint(component: AssistantMessageComponent): void {
		const queue = this.codePaintQueue ??= new CodePaintQueue();
		component.enableCodePaint(queue, this.repaintCompletedCode);
	}

	private readonly repaintCompletedCode = (component: AssistantMessageComponent): void => {
		if (!this.chatContainer.invalidateRetainedChild(component)) return;
		component.invalidate();
		this.ui.requestRender();
	};

	private addStreamingTranscriptItem(): void {
		if (!this.streamingComponent) return;
		this.streamingItemId ??= this.nextTranscriptItemId("assistant");
		this.streamingItem = this.chatContainer.addRetainedChild(this.streamingComponent, {
			id: this.streamingItemId,
			version: this.streamingItemVersion,
			completed: false,
		});
	}

	private renderSessionItems(
		items: readonly RenderSessionItem[],
		options: { updateFooter?: boolean; populateHistory?: boolean } = {},
		controls?: Map<object, "hide" | "redact">,
	): void {
		this.clearToolResultDiscoveries();
		const budgetGeneration = this.session.toolResultBudgetGeneration;
		const budgetRefreshPending = this.toolResultBudgetUiGeneration !== budgetGeneration;
		const budgetRediscovery = this.session.toolResultBudgetRediscoveryState;
		// A settings/history rebuild cannot acknowledge a budget whose next request
		// has not been projected yet. Consume its provenance only after success.
		if (budgetRediscovery !== "waiting") this.toolResultBudgetUiGeneration = budgetGeneration;
		this.finalizeReadToolGroup();
		this.clearDeferredReadArtifacts();
		this.pendingTools.clear();
		const renderedPendingTools = new Map<string, ToolExecutionComponent | ReadToolGroupComponent>();
		let discoverableMessages: Map<Extract<AgentMessage, { role: "toolResult" }>, ToolResultPresentation> | undefined;
		if (this.session.toolResultPresentationEnabled && (!budgetRefreshPending || budgetRediscovery === "ready")) {
			discoverableMessages = new Map();
			this.session.collectRecentToolResultPresentationsForUi(discoverableMessages, MAX_TOOL_RESULT_DISCOVERIES, budgetRefreshPending);
			this.toolResultBudgetUiGeneration = budgetGeneration;
		}
		let rebuildReadGroup: ReadToolGroupComponent | undefined;
		const finalizeRebuildReadGroup = () => {
			if (!rebuildReadGroup) return;
			rebuildReadGroup.finalize();
			this.completeTrackedToolIfReady(rebuildReadGroup);
			rebuildReadGroup = undefined;
		};
		const cacheEstimates = this.settingsManager.getShowCacheMissNotices()
			? collectCacheOverlapEstimates(this.sessionManager.getBranch())
			: undefined;

		if (options.updateFooter) {
			this.footer.invalidate();
			this.updateEditorBorderColor();
		}

		for (let index = 0; index < items.length; index++) {
			const item = items[index]!;
			if (isCustomSessionEntry(item)) {
				finalizeRebuildReadGroup();
				this.addCustomEntryToChat(item);
				continue;
			}

			const message = "role" in item ? item : item.message;
			if (message.role === "assistant") {
				const next = items[index + 1];
				const retried = message.stopReason === "error" && !("role" in item) && next !== undefined &&
					!("role" in next) && next.type === "message" && next.retryOf === item.id && next.parentId === item.id;
				this.addMessageToChat(message, undefined, !("role" in item) && item.swarmThinking === true, retried);
				for (const content of message.content) {
					if ((content.type === "text" && content.text.trim()) || (content.type === "thinking" && content.thinking.trim())) {
						finalizeRebuildReadGroup();
					} else if (content.type === "toolCall") {
						const decision = controls?.get(content);
						if (decision === "hide") continue;
						let component: ToolExecutionComponent | ReadToolGroupComponent;
						const renderers = decision === "redact" ? ARCHIVED_CONTROL_RENDERERS : this.getResolvedToolRenderers(content.name);
						if (content.name === "read" && renderers === this.session.getToolDefinition(content.name) && isGroupableReadCall(content.arguments)) {
							if (!rebuildReadGroup?.canAccept(content.arguments)) {
								finalizeRebuildReadGroup();
							rebuildReadGroup = new ReadToolGroupComponent(
								this.settingsManager.getShowImages(),
								this.settingsManager.getImageWidthCells(),
								this.invalidateRetainedReadGroupVisual,
								this.outputPad,
							);
								rebuildReadGroup.setExpanded(this.toolOutputExpanded);
								this.retainActiveToolComponent(rebuildReadGroup, content.id);
							}
							component = rebuildReadGroup;
							component.updateArgs(content.id, content.arguments);
							component.setArgsComplete(content.id);
						} else {
							finalizeRebuildReadGroup();
							component = this.createToolExecutionComponent(content.name, content.id,
								decision === "redact" ? EMPTY_CONTROL_ARGS : content.arguments, renderers);
							component.setExpanded(this.toolOutputExpanded);
							if (!component.isTaskControl) this.retainActiveToolComponent(component, content.id);
						}

						if (message.stopReason === "aborted" || message.stopReason === "error") {
							this.updateTrackedToolResult(component, content.id, UNDISPATCHED_TOOL_CALL);
						} else {
							renderedPendingTools.set(content.id, component);
						}
					}
				}
				if (message.stopReason !== "aborted" && message.stopReason !== "error") {
					const estimate = cacheEstimates?.get(message);
					if (estimate) this.addCacheOverlapNotice(estimate, message);
				} else finalizeRebuildReadGroup();
			} else if (message.role === "toolResult") {
				// Match tool results to pending tool components
				const component = renderedPendingTools.get(message.toolCallId);
				if (component) {
					const visible = this.updateTrackedToolResult(component, message.toolCallId, message);
					const presentation = visible && discoverableMessages?.get(message);
					if (presentation) {
						const registration = this.createToolResultDiscoveryRegistration(component, message.content);
						if (this.attachToolResultPresentation(message, registration, presentation)) {
							this.addAttachedToolResultDiscovery(message.toolCallId, registration);
						}
					}
					renderedPendingTools.delete(message.toolCallId);
				}
			} else {
				finalizeRebuildReadGroup();
				this.addMessageToChat(message, options);
			}
		}

		finalizeRebuildReadGroup();
		for (const [toolCallId, component] of renderedPendingTools) {
			this.pendingTools.set(toolCallId, component);
		}
		discoverableMessages?.clear();
		this.ui.requestRender();
	}

	/**
	 * Render session entries to chat. Used for initial load and rebuild after compaction.
	 * @param entries Archived entries on the selected branch; model context is separate
	 * @param options.updateFooter Update footer state
	 * @param options.populateHistory Add user messages to editor history
	 */
	private renderSessionEntries(
		entries: SessionEntry[],
		options: { updateFooter?: boolean; populateHistory?: boolean } = {},
	): void {
		// Coordinates belong to the transcript being replaced, even if its layout stays mounted.
		this.renderer.resetTextSelection();
		const items: RenderSessionItem[] = [];
		let assistant: Extract<SessionEntry, { type: "message" }> | undefined;
		let controls: Map<object, "hide" | "redact"> | undefined;
		let pendingSpawn: string | undefined;
		let checkpoint: Extract<SessionEntry, { type: "message" }> | undefined;
		let linked = false;
		let verification: string | undefined;
		let interrupted = false;
		let pendingIndex = 0;
		for (let index = 0; index < entries.length; index++) {
			const entry = entries[index];
			if (entry.type === "message") {
				if (verification && (entry.message.role === "assistant" || entry.message.role === "user")) {
					interrupted = true;
					verification = undefined;
				}
				if (entry.swarmCheckpoint !== undefined) {
					const mark = entry.swarmCheckpoint;
					linked = mark?.previous === undefined ? entries[0].parentId === null :
						linked && checkpoint?.id === mark.previous && checkpoint.swarmCheckpoint?.taskId === mark.taskId;
					checkpoint = entry;
				}
				if (entry.message.role === "assistant") {
					assistant = entry;
					if (pendingSpawn && entry.message.stopReason === "stop") {
						for (const part of entry.message.content ?? []) {
							if (part.type === "text" && part.text.trim()) { pendingSpawn = undefined; break; }
						}
					}
				} else if (entry.message.role === "user") assistant = pendingSpawn = undefined;
				if (entry.swarmCallEntryId || entry.swarmRedaction) {
					const match = archivedControlCall(assistant, entry, controls ??= new Map());
					if (match === true) {
						if (verification === entry.swarmVerificationId) verification = undefined;
					} else if (match) { pendingSpawn = match; pendingIndex = index; }
				}
			} else if (entry.type === "custom" && entry.customType === VERIFICATION_START) {
				// Verification holds the exclusive writer lease. A new batch cannot settle an earlier missing result.
				if (verification) interrupted = true;
				verification = startedVerification(entry.data, assistant?.id);
				if (!verification) interrupted = true;
				continue; // Recovery metadata never creates a transcript item or breaks a read group.
			} else if (entry.type === "custom" && entry.customType === "swarm-stopped-v1") {
				pendingSpawn = undefined;
				checkpoint = undefined;
			}
			if (entry.type === "compaction") {
				// The archived calls/results are already present on this branch. A retained
				// tail belongs to model context and must not duplicate them in the transcript.
				if (!isLocalCompactionMaintenance(entry)) items.push(createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp));
			} else if (entry.type === "custom" || (entry.type === "message" && entry.message.role === "assistant" &&
				(entry.swarmThinking === true || entry.retryOf !== undefined || entry.message.stopReason === "error") &&
				entry.message.content != null)) {
				items.push(entry);
			} else {
				for (const message of sessionEntryToContextMessages(entry)) items.push(message);
			}
		}
		this.renderSessionItems(items, options, controls);
		if (this.session.swarmRecovery) this.session.swarmRecovery = undefined;
		if ((!checkpoint && !pendingSpawn && !interrupted && !verification) || this.session.interactiveSwarm) return;
		let notice = interrupted || verification ? "团队验证记录中断，命令可能已运行，副作用待查。请勿直接重试。" : "";
		if (checkpoint) notice += swarmRecoveryNotice(checkpoint, this.sessionManager, linked);
		if (pendingSpawn) {
			// Only inspect the unmatched tail of this branch. Never run a historical tool or infer success from usage.
			const prefix = pendingSpawn + ":delegated:";
			let changed = false;
			for (let i = pendingIndex + 1; i < entries.length; i++) {
				const entry = entries[i];
				if (entry.type !== "custom" || entry.customType !== FILE_RESULT_ENTRY) continue;
				try {
					const envelope = parseFileResultEnvelope(entry.data);
					if (!envelope.toolCallId.startsWith(prefix)) continue;
					const record = parseFileResultPayload(envelope);
					if (record.phase === "commit" && record.status === "succeeded" && record.stateChanged === true) {
						changed = true;
						break;
					}
				} catch { /* Damaged records cannot establish a write. */ }
			}
			notice += "上次团队派工后没有最终答复。" + (changed ? "已有文件变更记录。" : "");
		}
		const manager = this.sessionManager;
		const leaf = entries.at(-1);
		if (leaf && leaf === manager.getLeafEntry()) {
			this.session.swarmRecovery = { sessionId: manager.getSessionId(), generation: manager.getContextGeneration(),
				leaf: leaf.id, notice };
		}
		this.showWarning(notice + "未自动续跑。请先核对工作区，再用 /swarm 继续 或说明剩余任务。");
	}

	/**
	 * Show an optional length-only estimate. Usage cannot prove shared prompt
	 * content, cache eligibility, server expiry, or avoidable billing.
	 */
	private maybeShowCacheMissNotice(message: AssistantMessage): void {
		if (!this.settingsManager.getShowCacheMissNotices()) return;
		this.showCacheOverlapEstimate(message);
	}

	private showCacheOverlapEstimate(message: AssistantMessage): void {
		// Entries don't contain `message` yet: message_end fires before persistence.
		this.cacheOverlapCursor ??= new CacheOverlapCursor();
		const estimate = this.cacheOverlapCursor.estimate(this.sessionManager, message);
		if (estimate) this.addCacheOverlapNotice(estimate, message);
	}

	private clearCacheOverlapCursor(): void {
		this.cacheOverlapCursor?.clear();
		this.cacheOverlapCursor = undefined;
	}

	private setCacheOverlapNotices(shown: boolean): void {
		this.settingsManager.setShowCacheMissNotices(shown);
		if (!shown) this.clearCacheOverlapCursor();
		this.rebuildChatFromMessages();
	}

	private addCacheOverlapNotice(estimate: CacheOverlapEstimate, message: AssistantMessage): void {
		if (estimate.uncachedOverlapUpperBound < 20_000) return;
		const usage = message.usage;
		const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
		const observation = this.session.getPrefixObservation?.(message);
		const requestChange = observation?.comparisonState === "available" && observation.diagnostic
			? ` Observed client request change: ${observation.diagnostic.reasonCode}; this is not a server diagnosis.` : "";
		const text = theme.fg("dim",
			`Recorded prompt usage: ${formatLocaleInteger(promptTokens)} tokens; cache read: ${formatLocaleInteger(usage.cacheRead)} (${(usage.cacheRead / promptTokens * 100).toFixed(1)}%). Length-only overlap bound: up to ${formatTokens(estimate.uncachedOverlapUpperBound)} tokens. Token counts do not establish shared content or a cache-miss cause.${requestChange}${codexFullRequestNotice(message)}`);
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(text, 1, 0));
	}

	renderInitialMessages(): void {
		const entries = this.sessionManager.getBranch();
		this.renderSessionEntries(entries, {
			updateFooter: true,
			populateHistory: true,
		});
		this.renderProjectTrustWarningIfNeeded();

		// Show compaction info if session was compacted
		let compactionCount = 0;
		for (const entry of entries) if (entry.type === "compaction" && !isLocalCompactionMaintenance(entry)) compactionCount++;
		if (compactionCount > 0) {
			const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
			this.showStatus(`Session compacted ${times}`);
		}
	}

	private renderProjectTrustWarningIfNeeded(): void {
		if (this.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(this.sessionManager.getCwd())) {
			return;
		}

		if (this.chatContainer.children.length > 0) {
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(
			new Text(
				theme.fg(
					"warning",
					`This project is not trusted. Project ${CONFIG_DIR_NAME} resources and packages are ignored. Use /trust to save a trust decision, then restart pi.`,
				),
				1,
				0,
			),
		);
	}

	async getUserInput(): Promise<string> {
		const queuedInput = this.pendingUserInputs.shift();
		if (queuedInput !== undefined) {
			return queuedInput;
		}

		return new Promise((resolve) => {
			this.onInputCallback = (text: string) => {
				this.onInputCallback = undefined;
				resolve(text);
			};
		});
	}

	private rebuildChatFromMessages(): void {
		this.chatContainer.clear();
		this.renderSessionEntries(this.sessionManager.getBranch());
	}

	// =========================================================================
	// Key handlers
	// =========================================================================

	private handleCtrlC(): void {
		const now = Date.now();
		if (now - this.lastSigintTime < 500) {
			this.handleShutdownAction();
		} else {
			this.clearEditor();
			this.lastSigintTime = now;
		}
	}

	private handleCtrlD(): void {
		// Only called when editor is empty (enforced by CustomEditor)
		this.handleShutdownAction();
	}

	/**
	 * Gracefully shutdown the agent.
	 * Stops the TUI before emitting shutdown events so extension UI cleanup cannot
	 * repaint the final frame while the process is exiting.
	 */
	private isShuttingDown = false;
	private shutdownOperation: Promise<void> | undefined;
	private quitConfirmationAbort: AbortController | undefined;
	private shutdownFromSignal = false;
	private terminalDisconnected = false;

	private shutdown(options?: { fromSignal?: boolean }): Promise<void> {
		if (options?.fromSignal) { this.shutdownFromSignal = true; this.quitConfirmationAbort?.abort(); }
		if (this.shutdownOperation) return this.shutdownOperation;
		let resolveOperation!: () => void;
		let rejectOperation!: (error: unknown) => void;
		const operation = new Promise<void>((resolve, reject) => {
			resolveOperation = resolve;
			rejectOperation = reject;
		});
		this.shutdownOperation = operation;
		void this.performShutdown(options).then(resolveOperation, rejectOperation);
		return operation;
	}

	private async performShutdown(options?: { fromSignal?: boolean }): Promise<void> {
		if (!this.shutdownFromSignal && this.session.extensionRunner.hasHandlers("session_before_shutdown")) {
			const confirmation = this.quitConfirmationAbort = new AbortController();
			try {
				const result = await this.session.extensionRunner.emit({
					type: "session_before_shutdown", signal: confirmation.signal, swarmPending: this.session.interactiveSwarm?.unfinished,
				});
				if (result?.cancel && !this.shutdownFromSignal) {
					this.shutdownOperation = undefined;
					this.shutdownRequested = false;
					return;
				}
			} catch (error) {
				if (!this.shutdownFromSignal) { this.shutdownOperation = undefined; this.shutdownRequested = false; throw error; }
			} finally { confirmation.abort(); this.quitConfirmationAbort = undefined; }
		}
		this.isShuttingDown = true;
		this.invalidateInitialization();
		this.tuiLifecycleGeneration++;
		this.markdownLinks?.retire();
		this.codePaintQueue?.retire();
		this.clipboardAbort?.abort();
		this.cancelAudioDraft();
		this.imageSubmissionRecovery = undefined;
		this.imageDraft?.clear();
		// Final UI ownership ends before any shutdown await or terminal disposal.
		// Session replacement keeps the normal reset callback while this mode lives.
		this.runtimeHost.setBeforeSessionInvalidate?.(undefined);
		this.runtimeHost.setRebindSession?.(undefined);
		this.closeExtensionUiContext();
		// Keep signal handlers registered until terminal cleanup has completed.
		// `signal-exit` checks the listener list during the same SIGTERM/SIGHUP
		// dispatch and re-sends the signal if only its own listeners remain.

		let cleanupError: unknown;
		let cleanupFailed = false;
		// UI handles are closed. Restore terminal ownership before waiting for
		// extension shutdown, which may remain pending without a lifecycle timeout.
		// Drain any in-flight Kitty key release events before stopping.
		// This prevents escape sequences from leaking to the parent shell over slow SSH.
		try {
			this.themeController.disableAutoSync();
		} catch (error) {
			if (!cleanupFailed) { cleanupFailed = true; cleanupError = error; }
		}
		try {
			await this.ui.terminal.drainInput(1000);
		} catch (error) {
			if (!cleanupFailed && !(this.terminalDisconnected && isDeadTerminalError(error))) {
				cleanupFailed = true; cleanupError = error;
			}
		}
		try {
			await this.stop();
		} catch (error) {
			if (!cleanupFailed) { cleanupFailed = true; cleanupError = error; }
		}
		// Runtime cleanup remains mandatory even when a terminal-local owner fails.
		try { await this.runtimeHost.dispose(); }
		catch (error) { if (!cleanupFailed) { cleanupFailed = true; cleanupError = error; } }
		if (cleanupFailed) throw cleanupError;
		// A failed output channel cannot acknowledge cursor/paste restoration.
		// Report terminal loss only after local owners and raw input are released.
		if (this.terminalDisconnected) return process.exit(129);

		const resumeCommand = this.shutdownFromSignal || options?.fromSignal ? undefined : formatResumeCommand(this.sessionManager);
		if (resumeCommand) {
			process.stdout.write(`${chalk.dim("To resume this session:")} ${resumeCommand}\n`);
		}

		process.exit(0);
	}

	private emergencyTerminalExit(): void {
		if (this.terminalDisconnected) return;
		this.terminalDisconnected = true;
		killTrackedDetachedChildren();
		// Repeated EPIPE/EIO notifications join the existing shutdown owner.
		// ProcessTerminal still rejects writes; its stop restores local input even
		// when restore controls fail. No recursive terminal-error hard exit.
		this.observeLifecyclePromise(this.shutdown({ fromSignal: true }));
	}

	/**
	 * Last-resort handler for uncaught exceptions. The TUI puts stdin into raw
	 * mode and hides the cursor; without this handler, an uncaught throw from
	 * anywhere (e.g. an extension's async `ChildProcess.on("exit")` callback)
	 * tears down the process while leaving the terminal in raw mode with no
	 * cursor, requiring `stty sane && reset` to recover.
	 *
	 * Unlike emergencyTerminalExit, the terminal is still alive here, so we
	 * call ui.stop() to restore cooked mode, the cursor, and disable bracketed
	 * paste / Kitty / modifyOtherKeys sequences.
	 */
	private uncaughtCrash(error: Error): void {
		if (this.isShuttingDown) {
			process.exit(1);
		}
		this.isShuttingDown = true;
		try {
			this.unregisterSignalHandlers();
		} catch {}
		try {
			killTrackedDetachedChildren();
		} catch {}
		this.observeLifecyclePromise(this.disposeAfterUncaughtCrash(error));
	}

	private async disposeAfterUncaughtCrash(error: Error): Promise<void> {
		try {
			// Use the final owner teardown, including UI callback detachment, even
			// when startup failed before reaching the interactive input loop.
			await this.stop();
		} catch (cleanupError) {
			console.error("Super Pi terminal cleanup failed:", cleanupError);
		}
		try {
			await this.runtimeHost.dispose();
		} catch (cleanupError) {
			console.error("Super Pi runtime cleanup failed:", cleanupError);
		} finally {
			console.error("Super Pi exiting due to uncaughtException:");
			console.error(error);
			process.exit(1);
		}
	}

	private requestExtensionShutdown(): void {
		if (this.shutdownRequested || this.isShuttingDown) return;
		this.shutdownRequested = true;
		this.observeLifecyclePromise(this.shutdownWhenIdle());
	}

	/** One waiter per shutdown request, including standalone custom-message drains. */
	private async shutdownWhenIdle(): Promise<void> {
		// Recheck after each await: another listener may admit work before we resume.
		while (!this.session.isIdle) await this.session.waitForIdle();
		await this.shutdown();
	}

	private registerSignalHandlers(): void {
		this.unregisterSignalHandlers();

		const signals: NodeJS.Signals[] = ["SIGTERM"];
		if (process.platform !== "win32") {
			signals.push("SIGHUP");
		}

		for (const signal of signals) {
			const handler = () => {
				// SIGHUP no longer hard-exits: graceful shutdown emits session_shutdown
				// first, then attempts terminal restore. A genuinely dead terminal
				// surfaces as an EIO on the restore writes, which the stdout/stderr
				// error handler converts into emergencyTerminalExit (see #4144, #5080).
				killTrackedDetachedChildren();
				this.observeLifecyclePromise(this.shutdown({ fromSignal: true }));
			};
			process.prependListener(signal, handler);
			this.signalCleanupHandlers.push(() => process.off(signal, handler));
		}

		const terminalErrorHandler = (error: Error) => {
			if (isDeadTerminalError(error)) {
				this.emergencyTerminalExit();
				return;
			}
			throw error;
		};
		process.stdout.on("error", terminalErrorHandler);
		process.stderr.on("error", terminalErrorHandler);
		this.signalCleanupHandlers.push(() => process.stdout.off("error", terminalErrorHandler));
		this.signalCleanupHandlers.push(() => process.stderr.off("error", terminalErrorHandler));

		// Restore the terminal before the process dies on any uncaught throw.
		// Without this, an unhandled exception from extension code (or anywhere
		// in pi) leaves the terminal in raw mode with no cursor.
		const uncaughtExceptionHandler = (error: Error) => this.uncaughtCrash(error);
		process.prependListener("uncaughtException", uncaughtExceptionHandler);
		this.signalCleanupHandlers.push(() => process.off("uncaughtException", uncaughtExceptionHandler));
	}

	private unregisterSignalHandlers(): void {
		for (const cleanup of this.signalCleanupHandlers) {
			cleanup();
		}
		this.signalCleanupHandlers = [];
	}

	private async handleCtrlZ(): Promise<void> {
		if (process.platform === "win32") {
			this.showStatus("Suspend to background is not supported on Windows");
			return;
		}
		if (this.activeSuspendGeneration !== 0) return;

		// Keep the event loop alive while suspended. Without this, stopping the TUI
		// can leave Node with no ref'ed handles, causing the process to exit on fg
		// before the SIGCONT handler gets a chance to restore the terminal.
		const generation = ++this.suspendGeneration;
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		this.activeSuspendGeneration = generation;
		this.activeSuspendLifecycleGeneration = lifecycleGeneration;
		this.activeSuspendKeepAlive = setInterval(InteractiveMode.keepSuspendAlive, 2 ** 30);

		// Ignore SIGINT while suspended so Ctrl+C in the terminal does not
		// kill the backgrounded process. The handler is removed on resume.
		process.on("SIGINT", this.ignoreSuspendSigint);

		// Set up handler to restore TUI when resumed
		process.once("SIGCONT", this.handleSuspendContinue);

		try {
			// Stop the TUI (restore terminal to normal mode)
			this.workerDock?.suspend();
			await this.ui.stop();
			if (
				this.activeSuspendGeneration !== generation ||
				this.tuiLifecycleGeneration !== lifecycleGeneration
			) {
				this.clearActiveSuspend(generation);
				return;
			}

			// Send SIGTSTP to process group (pid=0 means all processes in group)
			this.suspendProcessGroup();
		} catch (error) {
			this.clearActiveSuspend(generation);
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			throw error;
		}
	}

	private static keepSuspendAlive(): void {}

	private clearActiveSuspend(generation: number): void {
		if (this.activeSuspendGeneration !== generation) return;
		this.activeSuspendGeneration = 0;
		this.activeSuspendLifecycleGeneration = 0;
		const keepAlive = this.activeSuspendKeepAlive;
		this.activeSuspendKeepAlive = undefined;
		if (keepAlive !== undefined) clearInterval(keepAlive);
		if (this.ignoreSuspendSigint) process.removeListener("SIGINT", this.ignoreSuspendSigint);
		if (this.handleSuspendContinue) process.removeListener("SIGCONT", this.handleSuspendContinue);
	}

	private cancelActiveSuspend(): void {
		this.suspendGeneration++;
		const generation = this.activeSuspendGeneration;
		if (typeof generation === "number" && generation !== 0) this.clearActiveSuspend(generation);
	}

	private suspendProcessGroup(): void {
		process.kill(0, "SIGTSTP");
	}

	private async handleFollowUp(): Promise<void> {
		const text = (this.editor.getExpandedText?.() ?? this.editor.getText()).trim();
		if (this.audioDraft || text === "/audio" || text.startsWith("/audio ") || text === "/audio-clear") {
			this.showWarning("音频操作请使用普通回车，不能排队"); return;
		}
		if (this.blockPendingClipboardSubmit(text)) return;
		// Executing an extension command is not a message. Classify it before
		// transferring images, preserving follow-up semantics for prompt templates.
		if (this.imageDraft.items.length && this.isExtensionCommand(text)) {
			this.editor.addToHistory?.(text);
			this.editor.setText("");
			await this.session.prompt(text);
			return;
		}
		if (this.imageDraft.items.length) { await this.submitImageDraft(text, "followUp"); return; }
		if (!text) return;

		// Queue input during compaction (extension commands execute immediately)
		if (this.session.isCompacting) {
			if (this.isExtensionCommand(text)) {
				this.editor.addToHistory?.(text);
				this.editor.setText("");
				await this.session.prompt(text);
			} else {
				this.queueCompactionMessage(text, "followUp");
			}
			return;
		}

		// Alt+Enter queues a follow-up message (waits until agent finishes)
		// This handles extension commands (execute immediately), prompt template expansion, and queueing
		if (this.session.isStreaming) {
			this.editor.addToHistory?.(text);
			this.editor.setText("");
			const lifecycleGeneration = this.tuiLifecycleGeneration;
			try {
				await this.session.prompt(text, { streamingBehavior: "followUp" });
			} catch (error) {
				if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
				throw error;
			}
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			this.updatePendingMessagesDisplay();
			this.ui.requestRender();
		}
		// If not streaming, Alt+Enter acts like regular Enter (trigger onSubmit)
		else if (this.editor.onSubmit) {
			this.editor.setText("");
			this.editor.onSubmit(text);
		}
	}

	private handleDequeue(): void {
		const restored = this.restoreQueuedMessagesToEditor();
		if (restored === 0) {
			if (this.session.pendingMessageCount || this.compactionQueuedMessages.length) return;
			this.showStatus("No queued messages to restore");
		} else {
			this.showStatus(`Restored ${restored} queued message${restored > 1 ? "s" : ""} to editor`);
		}
	}

	private updateEditorBorderColor(): void {
		if (this.isBashMode) {
			this.editor.borderColor = theme.getBashModeBorderColor();
		} else {
			const level = this.session.thinkingLevel || "off";
			this.editor.borderColor = theme.getThinkingBorderColor(level);
		}
		this.ui.requestRender();
	}

	private cycleThinkingLevel(): void {
		const newLevel = this.session.cycleThinkingLevel();
		if (newLevel === undefined) {
			this.showStatus("Current model does not support thinking");
		} else {
			this.footer.invalidate();
			this.updateEditorBorderColor();
			this.showStatus(`Thinking level: ${newLevel}`);
		}
	}

	private async cycleModel(direction: "forward" | "backward"): Promise<void> {
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		try {
			const result = await this.session.cycleModel(direction);
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			if (result === undefined) {
				const msg = this.session.scopedModels.length > 0 ? "Only one model in scope" : "Only one model available";
				this.showStatus(msg);
			} else {
				this.footer.invalidate();
				this.updateEditorBorderColor();
				const thinkingStr =
					result.model.reasoning && result.thinkingLevel !== "off" ? ` (thinking: ${result.thinkingLevel})` : "";
				this.showStatus(`Switched to ${result.model.name || result.model.id}${thinkingStr}`);
			}
		} catch (error) {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private toggleToolOutputExpansion(): void {
		this.setToolsExpanded(!this.toolOutputExpanded);
	}

	private setToolsExpanded(expanded: boolean): void {
		if (expanded === this.toolOutputExpanded) return;

		this.toolOutputExpanded = expanded;
		this.transcriptRenderContext.expandVersion++;
		const activeHeader = this.customHeader ?? this.builtInHeader;
		if (isExpandable(activeHeader)) {
			activeHeader.setExpanded(expanded);
		}
		for (const container of [this.loadedResourcesContainer, this.chatContainer]) {
			for (const child of container.children) {
				if (isExpandable(child)) {
					child.setExpanded(expanded);
				}
			}
		}
		this.chatContainer.invalidateViewportHeights();
		this.showStatus(`Tool output: ${expanded ? "expanded" : "collapsed"}`);
	}

	private toggleThinkingBlockVisibility(): void {
		// After stop/reopen the last assistant still owns the toggle until a normal reply arrives.
		let swarm = !!this.session.interactiveSwarm;
		const children = this.chatContainer.children;
		for (let i = children.length - 1; !swarm && i >= 0; i--) {
			const child = children[i];
			if (child instanceof AssistantMessageComponent) {
				swarm = child.swarmThinking;
				break;
			}
		}
		if (swarm) this.expandSwarmThinking = !this.expandSwarmThinking;
		else {
			this.hideThinkingBlock = !this.hideThinkingBlock;
			this.expandSwarmThinking = !this.hideThinkingBlock;
			this.settingsManager.setHideThinkingBlock(this.hideThinkingBlock);
		}
		this.transcriptRenderContext.expandVersion++;

		// Rebuild chat from session messages
		this.chatContainer.clear();
		this.rebuildChatFromMessages();

		// If streaming, re-add the streaming component with updated visibility and re-render
		if (this.streamingComponent && this.streamingMessage) {
			this.streamingComponent.setHideThinkingBlock(this.streamingComponent.swarmThinking ? !this.expandSwarmThinking : this.hideThinkingBlock);
			this.streamingComponent.updateContent(this.streamingMessage, true);
			this.streamingItem = undefined;
			this.addStreamingTranscriptItem();
		}

		const hidden = swarm ? !this.expandSwarmThinking : this.hideThinkingBlock;
		this.showStatus(`Thinking blocks: ${hidden ? "hidden" : "visible"}`);
	}

	private async handleOpenExternalEditor(): Promise<void> {
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		const editorCmd = this.settingsManager.getExternalEditorCommand();
		const content = this.editor.getExpandedText?.() ?? this.editor.getText();
		this.workerDock?.suspend();
		await this.ui.stop();
		if (lifecycleGeneration !== this.tuiLifecycleGeneration) return;
		try {
			const result = await this.runExternalEditor({
				command: editorCmd,
				content,
			});
			if (lifecycleGeneration !== this.tuiLifecycleGeneration) return;
			if (result.status === "complete") {
				this.editor.setText(result.content);
			}
		} finally {
			if (lifecycleGeneration === this.tuiLifecycleGeneration) {
				this.workerDock?.resume();
				this.ui.start();
				this.ui.requestRender(true);
			}
		}
	}

	private runExternalEditor(options: Parameters<typeof editInExternalEditor>[0]): ReturnType<typeof editInExternalEditor> {
		return editInExternalEditor(options);
	}

	// =========================================================================
	// UI helpers
	// =========================================================================

	clearEditor(): void {
		this.cancelAudioDraft();
		this.clipboardAbort?.abort();
		this.imageDraft.clear();
		this.editor.setText("");
		this.ui.requestRender();
	}

	showError(errorMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new OutputText(theme.fg("error", `Error: ${errorMessage}`), this.outputPad, 0));
		this.ui.requestRender();
	}

	showWarning(warningMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("warning", `Warning: ${warningMessage}`), 1, 0));
		this.ui.requestRender();
	}

	showPackageUpdateNotification(packages: string[]): void {
		const action = theme.fg("accent", `${APP_NAME} update --extensions`);
		const updateInstruction = theme.fg("muted", "Package updates are available. Run ") + action;
		const packageLines = packages.map((pkg) => `- ${pkg}`).join("\n");

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.chatContainer.addChild(
			new Text(
				`${theme.bold(theme.fg("warning", "Package Updates Available"))}\n${updateInstruction}\n${theme.fg("muted", "Packages:")}\n${packageLines}`,
				1,
				0,
			),
		);
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.ui.requestRender();
	}

	/**
	 * Get all queued messages (read-only).
	 * Combines session queue and compaction queue.
	 */
	private getAllQueuedMessages(): { steering: string[]; followUp: string[] } {
		const steering = [...this.session.getSteeringMessages()];
		const followUp = [...this.session.getFollowUpMessages()];
		for (const message of this.compactionQueuedMessages) {
			(message.mode === "steer" ? steering : followUp).push(message.images?.length ? `${message.text} [已排队 · 含 ${message.images.length} 张图片]` : message.text);
		}
		return { steering, followUp };
	}

	/**
	 * Clear all queued messages and return their contents.
	 * Clears both session queue and compaction queue.
	 */
	private clearAllQueues(): { steering: string[]; followUp: string[] } {
		const { steering, followUp, imageMessages } = this.session.clearQueue();
		const orderedImages = [];
		for (const mode of ["steer", "followUp"] as const) {
			for (const item of imageMessages ?? []) if (item.mode === mode) orderedImages.push(item);
			for (const message of this.compactionQueuedMessages) if (message.mode === mode) {
				if (message.images && message.submission) orderedImages.push({ images: message.images, submission: message.submission });
				(mode === "steer" ? steering : followUp).push(message.text);
			}
		}
		// Queued text precedes the existing editor text; attachments use that same order.
		for (let i = orderedImages.length - 1; i >= 0; i--) this.imageDraft.restore(orderedImages[i].images, orderedImages[i].submission, true);
		this.compactionQueuedMessages = [];
		return { steering, followUp };
	}

	private updatePendingMessagesDisplay(): void {
		this.pendingMessagesContainer.clear();
		const { steering: steeringMessages, followUp: followUpMessages } = this.getAllQueuedMessages();
		if (steeringMessages.length > 0 || followUpMessages.length > 0) {
			this.pendingMessagesContainer.addChild(new Spacer(1));
			for (const message of steeringMessages) {
				const text = theme.fg("dim", `Steering: ${message}`);
				this.pendingMessagesContainer.addChild(new OutputTruncatedText(text, this.outputPad, 0));
			}
			for (const message of followUpMessages) {
				const text = theme.fg("dim", `Follow-up: ${message}`);
				this.pendingMessagesContainer.addChild(new OutputTruncatedText(text, this.outputPad, 0));
			}
			const dequeueHint = this.getAppKeyDisplay("app.message.dequeue");
			const hintText = theme.fg("dim", `↳ ${dequeueHint} to edit all queued messages`);
			this.pendingMessagesContainer.addChild(new OutputTruncatedText(hintText, this.outputPad, 0));
		}
	}

	private restoreQueuedMessagesToEditor(options?: { abort?: boolean; currentText?: string }): number {
		const size = this.session.getQueuedImageSize?.(false) ?? { count: 0, bytes: 0 };
		for (const item of this.imageDraft?.items ?? []) { size.count++; size.bytes += item.metadata?.bytes ?? 0; }
		for (const message of this.compactionQueuedMessages) for (const attachment of message.submission?.attachments ?? []) { size.count++; size.bytes += attachment.bytes; }
		if (size.count > 8 || size.bytes > 40 * 1024 * 1024) {
			if (options?.abort) this.agent.abort();
			this.showWarning("队列图片超出单个草稿限制，队列保持不变；可明确发送新消息继续处理，或用 /new 取消当前会话队列。清空当前草稿不会删除队列"); return 0;
		}
		const { steering, followUp } = this.clearAllQueues();
		const allQueued = [...steering, ...followUp];
		if (allQueued.length === 0) {
			this.updatePendingMessagesDisplay();
			if (options?.abort) {
				this.agent.abort();
			}
			return 0;
		}
		const queuedText = allQueued.join("\n\n");
		const currentText = options?.currentText ?? this.editor.getText();
		const combinedText = [queuedText, currentText].filter((t) => t.trim()).join("\n\n");
		this.editor.setText(combinedText);
		this.updatePendingMessagesDisplay();
		if (options?.abort) {
			this.agent.abort();
		}
		return allQueued.length;
	}

	private queueCompactionMessage(text: string, mode: "steer" | "followUp"): void {
		this.compactionQueuedMessages.push({ text, mode });
		this.editor.addToHistory?.(text);
		this.editor.setText("");
		this.updatePendingMessagesDisplay();
		this.showStatus("Queued message for after compaction");
	}

	private isExtensionCommand(text: string): boolean {
		if (!text.startsWith("/")) return false;

		const extensionRunner = this.session.extensionRunner;

		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		return !!extensionRunner.getCommand(commandName);
	}

	private async flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		if (this.compactionQueueFlushing || this.compactionQueuedMessages.length === 0) return;
		this.compactionQueueFlushing = true;
		const session = this.session;
		try {
			while (this.session === session && this.compactionQueuedMessages.length) {
				const message = this.compactionQueuedMessages[0];
				// Wait for admission/interception, not the entire provider run. Each TUI
				// submission crosses ordinary input exactly once before ownership transfers.
				const accepted = await new Promise<boolean>((resolve) => {
					let admitted = false;
					const operation = session.prompt(message.text, { streamingBehavior: message.mode,
						deferredInput: true,
						queueOnly: options?.willRetry, images: message.images, submission: message.submission,
						preflightResult: success => { if (success) { admitted = true; resolve(true); } },
					});
					void operation.then(() => resolve(admitted), error => {
						this.showError(`Failed to send queued message: ${error instanceof Error ? error.message : String(error)}`);
						resolve(false);
					});
				});
				if (!accepted || this.session !== session || this.compactionQueuedMessages[0] !== message) {
					if (options?.willRetry) throw new Error("Queued input admission failed; automatic retry paused and pending input retained");
					return;
				}
				this.compactionQueuedMessages.shift();
				this.updatePendingMessagesDisplay();
			}
		} finally { this.compactionQueueFlushing = false; }
	}

	/** Move pending bash components from pending area to chat */
	private flushPendingBashComponents(): void {
		for (const component of this.pendingBashComponents) {
			this.pendingMessagesContainer.removeChild(component);
			this.chatContainer.addChild(component);
		}
		this.pendingBashComponents = [];
	}

	// =========================================================================
	// Selectors
	// =========================================================================

	private disposeActiveSelector(): void {
		const dispose = this.activeSelectorDispose;
		this.activeSelectorToken = undefined;
		this.activeSelectorDispose = undefined;
		dispose?.();
	}

	/**
	 * Shows a selector component in place of the editor.
	 * @param create Factory that receives a `done` callback and returns the component and focus target
	 */
	private showSelector(
		create: (done: () => void) => { component: Component; focus: Component; dispose?: () => void },
	): void {
		this.cancelExtensionDialogs();
  const token = {};
		let dispose: (() => void) | undefined;
		const done = () => {
			dispose?.();
			if (this.activeSelectorToken !== token) return;
			this.activeSelectorToken = undefined;
			this.activeSelectorDispose = undefined;
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
		};
		const created = create(done);
		if (created.component instanceof PickerPanel) created.component.terminal = this.ui.terminal;
		dispose = created.dispose;
		this.disposeActiveSelector();
		if (created.component instanceof TrustSelectorComponent) {
			const trust = created.component;
			const overlay = this.ui.showOverlay(trust, { anchor: "bottom-left", width: "100%", maxHeight: "100%" });
			this.activeSelectorToken = token;
			this.activeSelectorDispose = dispose = () => {
				overlay.hide();
				trust.dispose();
			};
			return;
		}
		this.activeSelectorToken = token;
		this.activeSelectorDispose = dispose;
		this.editorContainer.clear();
		this.editorContainer.addChild(created.component);
		this.ui.setFocus(created.focus);
		this.ui.requestRender();
	}

	private applyOutputPad(padding: 0 | 1): void {
		if (this.outputPad === padding) return;
		this.outputPad = padding;
		this.transcriptRenderContext.settingsVersion++;
		this.updateContainerOutputPad(this.chatContainer, padding);
		this.updateContainerOutputPad(this.pendingMessagesContainer, padding);
		this.streamingComponent?.setOutputPad(padding);
		this.chatContainer.invalidateViewportHeights();
		this.ui.requestRender();
	}

	private updateContainerOutputPad(container: Container, padding: number): void {
		for (const child of container.children) {
			if ("setOutputPad" in child && typeof child.setOutputPad === "function") {
				child.setOutputPad(padding);
			}
		}
	}

	private showSettingsSelector(): void {
		this.showSelector((done) => {
			let selector: SettingsSelectorComponent | undefined;
			let previewing = false;
			const defaultProvider = this.settingsManager.getDefaultProvider();
			const defaultModelId = this.settingsManager.getDefaultModel();
			const defaultModel = defaultProvider && defaultModelId ? `${defaultProvider}/${defaultModelId}` : "not set";
			selector = new SettingsSelectorComponent(
				{
					autoCompact: this.session.autoCompactionEnabled,
					autoCompactPercentage: this.session.model ? this.settingsManager.getAutoCompactionPercentage(this.session.model.provider, this.session.model.id) : undefined,
					toolResultBudget: this.session.toolResultPresentationEnabled ? String(this.session.getToolResultBudgetStatus().budgetTokens ?? "unconfigured") : "off",
					defaultModel,
					currentModel: this.session.model,
					availableDefaultModels: this.session.modelRuntime.getAvailableSnapshot(),
					showImages: this.settingsManager.getShowImages(),
					imageWidthCells: this.settingsManager.getImageWidthCells(),
					autoResizeImages: this.settingsManager.getImageAutoResize(),
					blockImages: this.settingsManager.getBlockImages(),
					enableSkillCommands: this.settingsManager.getEnableSkillCommands(),
					steeringMode: this.session.steeringMode,
					followUpMode: this.session.followUpMode,
					transport: this.settingsManager.getTransport(),
					httpIdleTimeoutMs: this.settingsManager.getHttpIdleTimeoutMs(),
					thinkingLevel: this.session.thinkingLevel,
					modelThinkingLevels: this.settingsManager.getAllModelThinkingLevels(),
					currentTheme: this.settingsManager.getThemeSetting() || "dark",
					terminalTheme: this.themeController.getTerminalTheme(),
					availableThemes: getAvailableThemes(),
					hideThinkingBlock: this.hideThinkingBlock,
					showLinkUrls: this.settingsManager.getShowLinkUrls(),
					mermaidRenderingMode: this.settingsManager.getMermaidRenderingMode(),
					collapseChangelog: this.settingsManager.getCollapseChangelog(),
					enableInstallTelemetry: this.settingsManager.getEnableInstallTelemetry(),
					doubleEscapeAction: this.settingsManager.getDoubleEscapeAction(),
					treeFilterMode: this.settingsManager.getTreeFilterMode(),
					showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
					showCacheMissNotices: this.settingsManager.getShowCacheMissNotices(),
					defaultProjectTrust: this.settingsManager.getDefaultProjectTrust(),
					editorPaddingX: this.settingsManager.getEditorPaddingX(),
					outputPad: this.settingsManager.getOutputPad(),
					autocompleteMaxVisible: this.settingsManager.getAutocompleteMaxVisible(),
					quietStartup: this.settingsManager.getQuietStartup(),
					showTerminalProgress: this.settingsManager.getShowTerminalProgress(),
					fullscreenScrollbar: this.settingsManager.getFullscreenScrollbar(),
					warnings: this.settingsManager.getWarnings(),
				},
				{
					onToolResultBudgetChange: this.onToolResultBudgetSettingChange,
					onAutoCompactionPercentageChange: this.onAutoCompactionPercentageSettingChange,
					onAutoCompactChange: (enabled) => {
						this.session.setAutoCompactionEnabled(enabled);
						this.footer.setAutoCompactEnabled(enabled);
					},
					onShowImagesChange: (enabled) => {
						this.settingsManager.setShowImages(enabled);
						this.transcriptRenderContext.settingsVersion++;
						for (const child of this.chatContainer.children) {
							if (child instanceof ToolExecutionComponent || child instanceof ReadToolGroupComponent) {
								child.setShowImages(enabled);
							}
						}
						this.chatContainer.invalidateViewportHeights();
					},
					onImageWidthCellsChange: (width) => {
						this.settingsManager.setImageWidthCells(width);
						this.transcriptRenderContext.settingsVersion++;
						for (const child of this.chatContainer.children) {
							if (child instanceof ToolExecutionComponent || child instanceof ReadToolGroupComponent) {
								child.setImageWidthCells(width);
							}
						}
						this.chatContainer.invalidateViewportHeights();
					},
					onAutoResizeImagesChange: (enabled) => {
						this.settingsManager.setImageAutoResize(enabled);
					},
					onBlockImagesChange: (blocked) => {
						this.settingsManager.setBlockImages(blocked);
					},
					onEnableSkillCommandsChange: (enabled) => {
						this.settingsManager.setEnableSkillCommands(enabled);
						this.setupAutocompleteProvider();
					},
					onSteeringModeChange: (mode) => {
						this.session.setSteeringMode(mode);
					},
					onFollowUpModeChange: (mode) => {
						this.session.setFollowUpMode(mode);
					},
					onTransportChange: (transport) => {
						this.settingsManager.setTransport(transport);
						this.session.agent.transport = transport;
					},
					onHttpIdleTimeoutMsChange: (timeoutMs) => {
						this.settingsManager.setHttpIdleTimeoutMs(timeoutMs);
						configureHttpDispatcher(timeoutMs);
						this.showStatus(`HTTP idle timeout: ${formatHttpIdleTimeoutMs(timeoutMs)}`);
					},
					onModelThinkingLevelChange: (provider, modelId, level) => {
						this.settingsManager.setModelThinkingLevel(provider, modelId, level);
					},
					onModelThinkingLevelRemove: (provider, modelId) => {
						this.settingsManager.removeModelThinkingLevel(provider, modelId);
					},
					onThemeChange: (themeSetting) => {
						previewing = false;
						this.settingsManager.setTheme(themeSetting);
						this.observeLifecyclePromise(this.themeController.applyFromSettings());
					},
					onThemePreview: (themeName) => {
						previewing = themeName !== (this.settingsManager.getThemeSetting() || "dark");
						this.themeController.preview(themeName);
					},
					onHideThinkingBlockChange: (hidden) => {
						this.hideThinkingBlock = hidden;
						this.expandSwarmThinking = false;
						this.transcriptRenderContext.expandVersion++;
						this.settingsManager.setHideThinkingBlock(hidden);
						for (const child of this.chatContainer.children) {
							if (child instanceof AssistantMessageComponent) {
								child.setHideThinkingBlock(child.swarmThinking || hidden);
							}
						}
						this.chatContainer.clear();
						this.rebuildChatFromMessages();
					},
					onShowLinkUrlsChange: (show) => this.applyShowLinkUrls(show),
					onMermaidRenderingModeChange: (mode) => {
						this.settingsManager.setMermaidRenderingMode(mode);
						this.transcriptRenderContext.settingsVersion++;
						this.chatContainer.invalidate();
						this.ui.requestRender();
					},
					onShowCacheMissNoticesChange: (shown) => {
						this.setCacheOverlapNotices(shown);
					},
					onCollapseChangelogChange: (collapsed) => {
						this.settingsManager.setCollapseChangelog(collapsed);
					},
					onEnableInstallTelemetryChange: (enabled) => {
						this.settingsManager.setEnableInstallTelemetry(enabled);
					},
					onQuietStartupChange: (enabled) => {
						this.settingsManager.setQuietStartup(enabled);
					},
					onDefaultProjectTrustChange: (defaultProjectTrust) => {
						this.settingsManager.setDefaultProjectTrust(defaultProjectTrust);
					},
					onDoubleEscapeActionChange: (action) => {
						this.settingsManager.setDoubleEscapeAction(action);
					},
					onTreeFilterModeChange: (mode) => {
						this.settingsManager.setTreeFilterMode(mode);
					},
					onShowHardwareCursorChange: (enabled) => {
						this.settingsManager.setShowHardwareCursor(enabled);
						this.ui.setShowHardwareCursor(enabled);
					},
					onEditorPaddingXChange: (padding) => {
						this.settingsManager.setEditorPaddingX(padding);
						this.defaultEditor.setPaddingX(padding);
						if (this.editor !== this.defaultEditor && this.editor.setPaddingX !== undefined) {
							this.editor.setPaddingX(padding);
						}
					},
					onOutputPadChange: (padding) => {
						this.settingsManager.setOutputPad(padding);
						this.applyOutputPad(padding);
					},
					onAutocompleteMaxVisibleChange: (maxVisible) => {
						this.settingsManager.setAutocompleteMaxVisible(maxVisible);
						this.defaultEditor.setAutocompleteMaxVisible(maxVisible);
						if (this.editor !== this.defaultEditor && this.editor.setAutocompleteMaxVisible !== undefined) {
							this.editor.setAutocompleteMaxVisible(maxVisible);
						}
					},
					onShowTerminalProgressChange: (enabled) => {
						this.settingsManager.setShowTerminalProgress(enabled);
					},
					onFullscreenScrollbarChange: (mode) => {
						this.settingsManager.setFullscreenScrollbar(mode);
						this.applyFullscreenScrollbarSetting();
					},
					onWarningsChange: (warnings) => {
						this.settingsManager.setWarnings(warnings);
					},
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
			);
			return { component: selector, focus: selector.getSettingsList(), dispose: () => {
				if (previewing) this.themeController.preview(this.settingsManager.getThemeSetting() || "dark");
				previewing = false;
			} };
		});
	}

	private handleThinkingCommand(searchTerm?: string): void {
		const availableLevels = this.session.getAvailableThinkingLevels();
		if (!searchTerm) {
			this.showThinkingSelector();
			return;
		}

		const normalized = searchTerm.trim().toLowerCase();
		let level: ThinkingLevel | undefined;
		for (const candidate of availableLevels) {
			if (candidate.toLowerCase() !== normalized) continue;
			level = candidate;
			break;
		}
		if (!level) {
			this.showError(`Unknown thinking level "${searchTerm}". Available levels: ${availableLevels.join(", ")}.`);
			return;
		}
		this.selectThinkingLevel(level, false);
	}

	private selectThinkingLevel(level: ThinkingLevel, persist: boolean): void {
		try {
			this.session.setThinkingLevel(level, { persist });
			this.footer.invalidate();
			this.updateEditorBorderColor();
			this.showStatus(persist ? `Default thinking level: ${level}` : `Thinking level: ${level}`);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private showThinkingSelector(): void {
		this.showSelector((done) => {
			const selectLevel = (level: ThinkingLevel, persist: boolean) => {
				this.selectThinkingLevel(level, persist);
				done();
			};
			const selector = new ThinkingSelectorComponent(
				this.session.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
				this.session.getAvailableThinkingLevels(),
				(level) => selectLevel(level, false),
				() => {
					done();
					this.ui.requestRender();
				},
				(level) => selectLevel(level, true),
				this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
			);
			return { component: selector, focus: selector };
		});
	}

	private async handleModelCommand(searchTerm?: string): Promise<void> {
		const commandGeneration = ++this.modelCommandGeneration;
		this.cancelActiveModelLookup();
		if (!searchTerm) {
			this.showModelSelector();
			return;
		}

		const lifecycleGeneration = this.tuiLifecycleGeneration;
		const model = await this.findExactModelMatch(searchTerm);
		if (
			this.tuiLifecycleGeneration !== lifecycleGeneration ||
			this.modelCommandGeneration !== commandGeneration
		) {
			return;
		}
		if (model) {
			try {
				await this.session.setModel(model, { persist: false });
				if (
					this.tuiLifecycleGeneration !== lifecycleGeneration ||
					this.modelCommandGeneration !== commandGeneration
				) {
					return;
				}
				this.footer.invalidate();
				this.updateEditorBorderColor();
				this.showStatus(`Model: ${model.id}`);
				this.checkDaxnutsEasterEgg(model);
			} catch (error) {
				if (
					this.tuiLifecycleGeneration !== lifecycleGeneration ||
					this.modelCommandGeneration !== commandGeneration
				) {
					return;
				}
				this.showError(error instanceof Error ? error.message : String(error));
			}
			return;
		}

		this.showModelSelector(searchTerm);
	}

	private async findExactModelMatch(searchTerm: string): Promise<Model<any> | undefined> {
		const cachedModels =
			this.session.scopedModels.length > 0
				? this.session.scopedModels.map((scoped) => scoped.model)
				: [...this.session.modelRuntime.getAvailableSnapshot()];
		const cachedMatch = findExactModelReferenceMatch(searchTerm, cachedModels);
		if (cachedMatch || this.session.scopedModels.length > 0) return cachedMatch;

		this.showStatus("Refreshing model catalogs…");
		const controller = new AbortController();
		const generation = ++this.modelLookupGeneration;
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		this.activeModelLookupController = controller;
		const timeout = setTimeout(InteractiveMode.handleModelLookupTimeout, 15_000, this, controller, generation);
		this.activeModelLookupTimeout = timeout;
		try {
			const result = await refreshModelCatalogs(this.session.modelRuntime, controller.signal);
			if (
				this.activeModelLookupController !== controller ||
				this.modelLookupGeneration !== generation ||
				this.tuiLifecycleGeneration !== lifecycleGeneration
			) {
				return undefined;
			}
			if (result.aborted && this.modelLookupTimedOutGeneration === generation) {
				this.showWarning("Model refresh timed out; searching cached models.");
			} else if (result.errors.size > 0) {
				this.showWarning(`Could not refresh ${[...result.errors.keys()].join(", ")}; searching cached models.`);
			}
		} catch (error) {
			if (
				this.activeModelLookupController !== controller ||
				this.modelLookupGeneration !== generation ||
				this.tuiLifecycleGeneration !== lifecycleGeneration
			) {
				return undefined;
			}
			this.showWarning(
				this.modelLookupTimedOutGeneration === generation
					? "Model refresh timed out; searching cached models."
					: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			clearTimeout(timeout);
			if (this.activeModelLookupTimeout === timeout) this.activeModelLookupTimeout = undefined;
			if (this.activeModelLookupController === controller && this.modelLookupGeneration === generation) {
				this.activeModelLookupController = undefined;
				this.modelLookupTimedOutGeneration = 0;
			}
		}
		if (this.modelLookupGeneration !== generation || this.tuiLifecycleGeneration !== lifecycleGeneration) {
			return undefined;
		}
		return findExactModelReferenceMatch(searchTerm, [...this.session.modelRuntime.getAvailableSnapshot()]);
	}

	/** Update the footer's available provider count from the current snapshot without refreshing catalogs. */
	private updateAvailableProviderCount(): void {
		const models =
			this.session.scopedModels.length > 0
				? this.session.scopedModels.map((scoped) => scoped.model)
				: this.session.modelRuntime.getAvailableSnapshot();
		const uniqueProviders = new Set(models.map((model) => model.provider));
		this.footerDataProvider.setAvailableProviderCount(uniqueProviders.size);
	}

	private maybeSaveImplicitProjectTrustAfterReload(): boolean {
		const cwd = this.sessionManager.getCwd();
		if (this.autoTrustOnReloadCwd !== cwd) {
			return false;
		}
		if (!this.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(cwd)) {
			return false;
		}

		const trustStore = new ProjectTrustStore(this.runtimeHost.services.agentDir);
		try {
			if (trustStore.get(cwd) !== null) {
				this.autoTrustOnReloadCwd = undefined;
				return false;
			}
			trustStore.set(cwd, true);
			this.autoTrustOnReloadCwd = undefined;
			return true;
		} catch (error) {
			this.showWarning(
				`Could not save project trust after reload: ${error instanceof Error ? error.message : String(error)}`,
			);
			return false;
		}
	}

	private showTrustSelector(): void {
		const cwd = this.sessionManager.getCwd();
		const trustStore = new ProjectTrustStore(this.runtimeHost.services.agentDir);
		let savedDecision = null;
		let conflict: ProjectTrustConflictError | undefined;
		try {
			savedDecision = trustStore.getEntry(cwd);
		} catch (error) {
			if (!(error instanceof ProjectTrustConflictError)) throw error;
			conflict = error;
		}
		this.showSelector((done) => {
			const selector = new TrustSelectorComponent({
				tui: this.ui,
				cwd,
				savedDecision,
				conflict,
				projectTrusted: this.settingsManager.isProjectTrusted(),
				onSelect: (selection) => {
					trustStore.setMany(selection.updates);
					done();
					this.showStatus(
						`Saved trust decision: ${selection.trusted ? "trusted" : "untrusted"}. Restart Super Pi for this to take effect.`,
					);
				},
				onCancel: () => {
					done();
					this.ui.requestRender();
				},
			});
			return { component: selector, focus: selector };
		});
	}

	private showModelSelector(initialSearchInput?: string): void {
		this.showSelector((done) => {
			const selectModel = async (model: Model<any>, persist: boolean) => {
				const lifecycleGeneration = this.tuiLifecycleGeneration;
				try {
					await this.session.setModel(model, { persist });
					if (lifecycleGeneration !== this.tuiLifecycleGeneration) return;
					this.footer.invalidate();
					this.updateEditorBorderColor();
					done();
					this.showStatus(persist ? `Default model: ${model.provider}/${model.id}` : `Model: ${model.id}`);
					this.checkDaxnutsEasterEgg(model);
				} catch (error) {
					if (lifecycleGeneration !== this.tuiLifecycleGeneration) return;
					done();
					this.showError(error instanceof Error ? error.message : String(error));
				}
			};
			const defaultProvider = this.settingsManager.getDefaultProvider();
			const defaultModel = this.settingsManager.getDefaultModel();
			const selector = new ModelSelectorComponent(
				this.ui,
				this.session.model,
				this.session.modelRuntime,
				this.session.scopedModels,
				(model) => selectModel(model, false),
				() => {
					done();
					this.ui.requestRender();
				},
				initialSearchInput,
				(model) => selectModel(model, true),
				defaultProvider && defaultModel ? { provider: defaultProvider, id: defaultModel } : undefined,
			);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
	}

	private bindWorkerDock(): void {
		if (!this.workerDock) return;
		const team = this.session.interactiveSwarm;
		this.workerDock.bind(team?.activity ?? this.session.resourceLoader.getExtensions().runtime.nativeTasks?.subagentActivity?.(), !!team);
	}

	private async handleSwarmCommand(text: string): Promise<void> {
		let args = text.slice(6).trim();
		const generation = this.tuiLifecycleGeneration;
		try {
			if (!args) {
				if (this.session.interactiveSwarm) args = "ui";
				else {
					const choice = await this.showExtensionSelector("团队协作 · 也可直接输入 /swarm 任务",
						["开启团队", "配置成员模型"], { kind: "question", menu: {} });
					if (!choice || generation !== this.tuiLifecycleGeneration) return;
					if (choice === "配置成员模型") args = "models";
				}
			}
			if (args === "stop") {
				if (this.session.interactiveSwarm && !this.session.isIdle) await this.session.abort();
				await this.session.stopSwarm();
				if (generation === this.tuiLifecycleGeneration) this.bindWorkerDock();
				return;
			}
			if (args === "ui") {
				const team = this.session.interactiveSwarm;
				if (!team) throw Error("请先使用 /swarm 开启团队。");
				const { SwarmPanel } = await import("./components/swarm-panel.ts");
				if (generation !== this.tuiLifecycleGeneration || team !== this.session.interactiveSwarm) return;
				let panel: InstanceType<typeof SwarmPanel> | undefined;
				try {
					await this.showInfoPanel((tui, done) => panel = new SwarmPanel(team, tui, done), MENU_OVERLAY);
				} finally { panel?.dispose(); }
				return;
			}
			if (args === "models") {
				const pool = await this.session.swarmModelSelection();
				if (generation !== this.tuiLifecycleGeneration) return;
				this.showSelector(done => {
					const selector = new ScopedModelsSelectorComponent({ ...pool, swarm: true }, {
						onChange() {},
						onPersist: ids => {
							if (generation !== this.tuiLifecycleGeneration) return;
							try { pool.save(ids); done(); this.ui.requestRender(); }
							catch (error) { this.showError(error instanceof Error ? error.message : String(error)); }
						},
						onCancel: () => { done(); this.ui.requestRender(); },
					});
					return { component: selector, focus: selector };
				});
				return;
			}
			if (args === "explore") throw Error("请使用 /swarm explore <问题>");
			if (args === "build") throw Error("请使用 /swarm build <任务>");
			if (args === "boost") throw Error("请使用 /swarm boost <难题>");
			if (!this.session.isIdle || this.session.isCompacting || this.session.requiresUserInput) throw Error("请等待当前回合或交互结束。");
			if (!this.session.interactiveSwarm && this.expandSwarmThinking) {
				this.expandSwarmThinking = false;
				this.transcriptRenderContext.expandVersion++;
				this.chatContainer.clear();
				this.rebuildChatFromMessages();
			}
			const team = await this.session.enableInteractiveSwarm(!!args);
			if (generation !== this.tuiLifecycleGeneration || team !== this.session.interactiveSwarm) return;
			this.workerDock.bind(team.activity, true);
			if (args) {
				team.selectTask(args);
				try { await this.session.prompt(text, { expandPromptTemplates: false }); }
				finally { if (this.session.isIdle) team.wake.setBusy(false); }
			}
		} catch (error) {
			if (generation === this.tuiLifecycleGeneration) this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private showModelsSelector(): void {
		let availableModels = [...this.session.modelRuntime.getAvailableSnapshot()];
		let availableModelIds = new Set(availableModels.map((model) => `${model.provider}/${model.id}`));
		const configuredPatterns = this.settingsManager.getEnabledModels();
		const sessionScopedModels = this.session.scopedModels;
		const configuredEnabledIds = (models: readonly Model<any>[]): string[] | null => {
			if (!configuredPatterns?.length) return null;
			const resolved = resolveModelScopeFromModels(configuredPatterns, models);
			const ids = resolved.scopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`);
			for (const diagnostic of resolved.diagnostics) {
				if (diagnostic.code === "no-match" && !ids.includes(diagnostic.pattern)) ids.push(diagnostic.pattern);
			}
			return ids;
		};

		let currentEnabledIds =
			sessionScopedModels.length > 0
				? sessionScopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`)
				: configuredEnabledIds(availableModels);
		let selectionChanged = false;

		const updateSessionModels = (enabledIds: string[] | null): void => {
			currentEnabledIds = enabledIds === null ? null : [...enabledIds];
			const hasEnabledAvailableModel = enabledIds?.some((id) => availableModelIds.has(id)) ?? false;
			const allAvailableModelsEnabled =
				enabledIds !== null && [...availableModelIds].every((id) => enabledIds.includes(id));
			if (enabledIds && hasEnabledAvailableModel && !allAvailableModelsEnabled) {
				const newScopedModels = resolveModelScopeFromModels(enabledIds, availableModels).scopedModels;
				this.session.setScopedModels(
					newScopedModels.map((scoped) => ({
						model: scoped.model,
						thinkingLevel: scoped.thinkingLevel,
					})),
				);
			} else {
				this.session.setScopedModels([]);
			}
			this.updateAvailableProviderCount();
			this.ui.requestRender();
		};

		this.showSelector((done) => {
			let disposed = false;
			let timedOut = false;
			const controller = new AbortController();
			const timeout = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, 15_000);
			const selector = new ScopedModelsSelectorComponent(
				{
					allModels: availableModels,
					enabledModelIds: currentEnabledIds,
					refreshStatus: "Refreshing model catalogs…",
				},
				{
					onChange: (enabledIds) => {
						selectionChanged = true;
						updateSessionModels(enabledIds);
					},
					onPersist: (enabledIds) => {
						const allEnabled =
							enabledIds !== null &&
							enabledIds.length === availableModels.length &&
							enabledIds.every((id) => availableModelIds.has(id));
						const newPatterns = enabledIds === null || allEnabled ? undefined : enabledIds;
						this.settingsManager.setEnabledModels(newPatterns ? [...newPatterns] : undefined);
						this.showStatus("Model selection saved to settings");
					},
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
			);
			void refreshModelCatalogs(this.session.modelRuntime, controller.signal)
				.then((result) => {
					if (disposed) return;
					availableModels = [...this.session.modelRuntime.getAvailableSnapshot()];
					availableModelIds = new Set(availableModels.map((model) => `${model.provider}/${model.id}`));
					if (!selectionChanged && sessionScopedModels.length === 0) {
						currentEnabledIds = configuredEnabledIds(availableModels);
						selector.updateModels(availableModels, currentEnabledIds);
					} else {
						selector.updateModels(availableModels);
					}
					if (currentEnabledIds !== null) updateSessionModels(currentEnabledIds);
					if (result.aborted && timedOut) {
						selector.setRefreshStatus("Model refresh timed out; showing cached models.", "warning");
					} else if (result.errors.size > 0) {
						selector.setRefreshStatus(
							`Could not refresh ${[...result.errors.keys()].join(", ")}; showing cached models.`,
							"warning",
						);
					} else {
						selector.setRefreshStatus("Model catalogs refreshed.", "success");
					}
					this.ui.requestRender();
				})
				.catch((error: unknown) => {
					if (disposed) return;
					selector.setRefreshStatus(
						timedOut
							? "Model refresh timed out; showing cached models."
							: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`,
						"warning",
					);
					this.ui.requestRender();
				})
				.finally(() => clearTimeout(timeout));
			return {
				component: selector,
				focus: selector,
				dispose: () => {
					disposed = true;
					clearTimeout(timeout);
					controller.abort();
				},
			};
		});
	}

	private showUserMessageSelector(): void {
		const userMessages = this.session.getUserMessagesForForking();

		if (userMessages.length === 0) {
			this.showStatus("No messages to fork from");
			return;
		}

		const initialSelectedId = userMessages[userMessages.length - 1]?.entryId;

		this.showSelector((done) => {
			const selector = new UserMessageSelectorComponent(
				userMessages.map((m) => ({ id: m.entryId, text: m.text })),
				async (entryId) => {
					const lifecycleGeneration = this.tuiLifecycleGeneration;
					done();
					try {
						const result = await this.runtimeHost.fork(entryId);
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
						if (result.cancelled) {
							this.ui.requestRender();
							return;
						}

						this.editor.setText(result.selectedText ?? "");
						this.showStatus("Forked to new session");
					} catch (error: unknown) {
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
						this.showError(error instanceof Error ? error.message : String(error));
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				initialSelectedId,
			);
			return { component: selector, focus: selector.getMessageList(), dispose: () => selector.dispose() };
		});
	}

	private async handleCloneCommand(): Promise<void> {
		const leafId = this.sessionManager.getLeafId();
		if (!leafId) {
			this.showStatus("Nothing to clone yet");
			return;
		}

		const lifecycleGeneration = this.tuiLifecycleGeneration;
		try {
			const result = await this.runtimeHost.fork(leafId, { position: "at" });
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			if (result.cancelled) {
				this.ui.requestRender();
				return;
			}

			this.editor.setText("");
			this.showStatus("Cloned to new session");
		} catch (error: unknown) {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private showTreeSelector(initialSelectedId?: string): void {
		const tree = this.sessionManager.getTree();
		const realLeafId = this.sessionManager.getLeafId();
		const initialFilterMode = this.settingsManager.getTreeFilterMode();

		if (tree.length === 0) {
			this.showStatus("No entries in session");
			return;
		}

		this.showSelector((done) => {
			const selector = new TreeSelectorComponent(
				tree,
				realLeafId,
				this.ui.terminal.rows,
				async (entryId) => {
					const lifecycleGeneration = this.tuiLifecycleGeneration;
					const current = entryId === this.sessionManager.getLeafId() ? this.sessionManager.getLeafEntry() : undefined;
					if (current?.id === entryId && treeNavigationLeafId(current) === entryId) {
						done();
						this.showStatus("Already at this point");
						return;
					}

					// Ask about summarization
					done(); // Close selector first

					// Loop until user makes a complete choice or cancels to tree
					let wantsSummary = false;
					let customInstructions: string | undefined;

					// Check if we should skip the prompt (user preference to always default to no summary)
					if (!this.settingsManager.getBranchSummarySkipPrompt()) {
						while (true) {
							const summaryChoice = await this.showExtensionSelector("Summarize branch?", [
								"No summary",
								"Summarize",
								"Summarize with custom prompt",
							]);
							if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;

							if (summaryChoice === undefined) {
								// User pressed escape - re-show tree selector with same selection
								this.showTreeSelector(entryId);
								return;
							}

							wantsSummary = summaryChoice !== "No summary";

							if (summaryChoice === "Summarize with custom prompt") {
								customInstructions = await this.showExtensionEditor("Custom summarization instructions");
								if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
								if (customInstructions === undefined) {
									// User cancelled - loop back to summary selector
									continue;
								}
							}

							// User made a complete choice
							break;
						}
					}

					// The user committed to navigating: stop the active response first.
					if (this.session.isStreaming) {
						this.restoreQueuedMessagesToEditor();
						await this.session.abort();
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
					}

					// Set up escape handler and status indicator if summarizing
					let showingSummaryIndicator = false;
					const originalOnEscape = this.defaultEditor.onEscape;

					if (wantsSummary) {
						this.defaultEditor.onEscape = () => {
							this.session.abortBranchSummary();
						};
						this.chatContainer.addChild(new Spacer(1));
						this.showStatusIndicator(new BranchSummaryStatusIndicator(this.ui));
						showingSummaryIndicator = true;
						this.ui.requestRender();
					}

					try {
						const result = await this.session.navigateTree(entryId, {
							summarize: wantsSummary,
							customInstructions,
						});
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;

						if (result.aborted) {
							// Summarization aborted - re-show tree selector with same selection
							this.showStatus("Branch summarization cancelled");
							this.showTreeSelector(entryId);
							return;
						}
						if (result.cancelled) {
							this.showStatus("Navigation cancelled");
							return;
						}

						// Update UI
						this.chatContainer.clear();
						this.renderInitialMessages();
						if (result.editorText && !this.editor.getText().trim()) {
							this.editor.setText(result.editorText);
						}
						this.showStatus("Navigated to selected point");
						await this.flushCompactionQueue({ willRetry: false });
					} catch (error) {
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
						this.showError(error instanceof Error ? error.message : String(error));
					} finally {
						if (showingSummaryIndicator && this.tuiLifecycleGeneration === lifecycleGeneration) {
							this.clearStatusIndicator("branchSummary");
						}
						this.defaultEditor.onEscape = originalOnEscape;
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				(entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
					this.ui.requestRender();
				},
				initialSelectedId,
				initialFilterMode,
			);
			selector.onCopy = async (text) => {
				if (!text) {
					this.showError("Selected entry has no text to copy");
					return;
				}
				const lifecycleGeneration = this.tuiLifecycleGeneration;
				try {
					await this.copyTextToClipboard(text);
					if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
					this.showStatus("Copied selected message to clipboard");
				} catch (error) {
					if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
					this.showError(error instanceof Error ? error.message : String(error));
				}
			};
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
	}

	private showSessionSelector(): void {
		const cache = this.resumeListCache ??= new SessionListCache();
		this.showSelector((done) => {
			const selector = new SessionSelectorComponent(
				(onProgress) =>
					SessionManager.list(this.sessionManager.getCwd(), this.sessionManager.getSessionDir(), onProgress, cache),
				(onProgress) => SessionManager.listAll(
					this.sessionManager.usesDefaultSessionDir() ? undefined : this.sessionManager.getSessionDir(), onProgress, cache,
				),
				async (sessionPath) => {
					done();
					await this.handleResumeSession(sessionPath);
				},
				() => {
					done();
					this.ui.requestRender();
				},
				this.handleShutdownAction,
				() => this.ui.requestRender(),
				{
					renameSession: async (sessionFilePath: string, nextName: string | undefined) => {
						const next = (nextName ?? "").trim();
						if (!next) return;
						const mgr = SessionManager.open(sessionFilePath);
						mgr.appendSessionInfo(next);
					},
					showRenameHint: true,
					agentDir: this.runtimeHost.services.agentDir,
					keybindings: this.keybindings,
				},

				this.sessionManager.getSessionFile(),
			);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
	}

	private async handleResumeSession(
		sessionPath: string,
		options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
	): Promise<{ cancelled: boolean }> {
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		this.clearStatusIndicator();
		try {
			const result = await this.runtimeHost.switchSession(sessionPath, {
				withSession: options?.withSession,
				projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
			});
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return { cancelled: true };
			if (result.cancelled) {
				return result;
			}
			this.showStatus("Resumed session");
			return result;
		} catch (error: unknown) {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return { cancelled: true };
			if (error instanceof MissingSessionCwdError) {
				const selectedCwd = await this.promptForMissingSessionCwd(error);
				if (this.tuiLifecycleGeneration !== lifecycleGeneration) return { cancelled: true };
				if (!selectedCwd) {
					this.showStatus("Resume cancelled");
					return { cancelled: true };
				}
				const result = await this.runtimeHost.switchSession(sessionPath, {
					cwdOverride: selectedCwd,
					withSession: options?.withSession,
					projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
				});
				if (this.tuiLifecycleGeneration !== lifecycleGeneration) return { cancelled: true };
				if (result.cancelled) {
					return result;
				}
				this.showStatus("Resumed session in current cwd");
				return result;
			}
			return this.handleFatalRuntimeError("Failed to resume session", error);
		}
	}

	private getLoginProviderOptions(authType?: "oauth" | "api_key"): AuthSelectorProvider[] {
		const options: AuthSelectorProvider[] = [];
		for (const provider of this.session.modelRuntime.getProviders()) {
			const authStatus = this.session.modelRuntime.getProviderAuthStatus(provider.id);
			const status = authStatus.configured
				? {
						type: this.session.modelRuntime.isUsingOAuth(provider.id) ? ("oauth" as const) : ("api_key" as const),
						source: authStatus.label ?? authStatus.source,
					}
				: undefined;
			if ((!authType || authType === "oauth") && provider.auth.oauth) {
				options.push({
					id: provider.id,
					name: provider.name,
					authType: "oauth",
					method: provider.auth.oauth,
					status,
				});
			}
			if ((!authType || authType === "api_key") && provider.auth.apiKey) {
				options.push({
					id: provider.id,
					name: provider.name,
					authType: "api_key",
					method: provider.auth.apiKey,
					status,
				});
			}
		}
		return options.sort((a, b) => a.name.localeCompare(b.name));
	}

	private async getLogoutProviderOptions(): Promise<AuthSelectorProvider[]> {
		return (await this.session.modelRuntime.listCredentials({ signal: AbortSignal.timeout(15_000) }))
			.map(({ providerId, type }) => ({
				id: providerId,
				name: this.session.modelRuntime.getProvider(providerId)?.name ?? providerId,
				authType: type,
				status: { type, source: "stored credential" },
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	private findLoginProviderOptions(providerRef: string): AuthSelectorProvider[] {
		const normalizedProviderRef = providerRef.trim().toLowerCase();
		if (!normalizedProviderRef) {
			return [];
		}

		return this.getLoginProviderOptions().filter(
			(provider) =>
				provider.id.toLowerCase() === normalizedProviderRef ||
				provider.name.toLowerCase() === normalizedProviderRef,
		);
	}

	private async handleLoginCommand(providerRef?: string): Promise<void> {
		if (!providerRef) {
			this.showLoginAuthTypeSelector();
			return;
		}

		const providerOptions = this.findLoginProviderOptions(providerRef);
		if (providerOptions.length === 1) {
			await this.startProviderLogin(providerOptions[0]!);
			return;
		}

		if (providerOptions.length > 1) {
			const providerIds = new Set(providerOptions.map((provider) => provider.id));
			if (providerIds.size === 1) {
				this.showLoginAuthTypeSelector(providerOptions);
				return;
			}
		}

		this.showLoginProviderSelector(undefined, providerRef);
	}

	private async startProviderLogin(providerOption: AuthSelectorProvider): Promise<void> {
		if (providerOption.authType === "oauth") {
			await this.showLoginDialog(providerOption.id, providerOption.name);
		} else if (providerOption.method?.login) {
			await this.showApiKeyLoginDialog(providerOption.id, providerOption.name);
		} else {
			this.showAmbientAuthDialog(providerOption);
		}
	}

	private showLoginAuthTypeSelector(providerOptions?: AuthSelectorProvider[]): void {
		const oauthProvider = providerOptions?.find((provider) => provider.authType === "oauth");
		const oauthLoginLabel =
			oauthProvider?.method && "loginLabel" in oauthProvider.method ? oauthProvider.method.loginLabel : undefined;
		const subscriptionLabel = oauthLoginLabel ?? "Sign in with an account";
		const apiKeyLabel = "Sign in with an API key";
		const availableAuthTypes = providerOptions
			? new Set(providerOptions.map((provider) => provider.authType))
			: new Set<AuthSelectorProvider["authType"]>(["oauth", "api_key"]);
		const options: string[] = [];
		if (availableAuthTypes.has("oauth")) {
			options.push(subscriptionLabel);
		}
		if (availableAuthTypes.has("api_key")) {
			options.push(apiKeyLabel);
		}

		if (options.length === 0) {
			this.showStatus("No login methods available.");
			return;
		}

		if (providerOptions && options.length === 1) {
			const providerOption = providerOptions[0];
			if (providerOption) {
				this.observeLifecyclePromise(this.startProviderLogin(providerOption));
			}
			return;
		}

		const title = providerOptions?.[0]
			? `Select authentication method for ${providerOptions[0].name}:`
			: "Select authentication method:";
		this.showSelector((done) => {
			const selector = new ExtensionSelectorComponent(
				title,
				options,
				(option) => {
					done();
					const authType = option === subscriptionLabel ? "oauth" : "api_key";
					if (providerOptions) {
						const providerOption = providerOptions.find((provider) => provider.authType === authType);
						if (providerOption) {
							this.observeLifecyclePromise(this.startProviderLogin(providerOption));
						}
						return;
					}
					this.showLoginProviderSelector(authType);
				},
				() => {
					done();
					this.ui.requestRender();
				},
				{ tui: this.ui },
			);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
	}

	private showLoginProviderSelector(authType?: AuthSelectorProvider["authType"], initialSearchInput?: string): void {
		const providerOptions = this.getLoginProviderOptions(authType);
		if (providerOptions.length === 0) {
			const message =
				authType === "oauth"
					? "No subscription providers available."
					: authType === "api_key"
						? "No API key providers available."
						: "No login providers available.";
			this.showStatus(message);
			return;
		}

		this.showSelector((done) => {
			const selector = new OAuthSelectorComponent(
				"login",
				providerOptions,
				async (providerId, selectedAuthType) => {
					done();

					const providerOption = providerOptions.find(
						(provider) => provider.id === providerId && provider.authType === selectedAuthType,
					);
					if (!providerOption) {
						return;
					}

					await this.startProviderLogin(providerOption);
				},
				() => {
					done();
					if (authType) {
						this.showLoginAuthTypeSelector();
					} else {
						this.ui.requestRender();
					}
				},
				initialSearchInput,
			);
			return { component: selector, focus: selector };
		});
	}

	private async showOAuthSelector(mode: "login" | "logout"): Promise<void> {
		if (mode === "login") {
			this.showLoginAuthTypeSelector();
			return;
		}

		const lifecycleGeneration = this.tuiLifecycleGeneration;
		let providerOptions: AuthSelectorProvider[];
		try {
			providerOptions = await this.getLogoutProviderOptions();
		} catch (error) {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			this.showError(`Could not read stored credentials: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
		if (providerOptions.length === 0) {
			this.showStatus(
				"No stored credentials to remove. /logout only removes credentials saved by /login; environment variables and models.json config are unchanged.",
			);
			return;
		}

		this.showSelector((done) => {
			const selector = new OAuthSelectorComponent(
				mode,
				providerOptions,
				async (providerId: string) => {
					done();
					if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;

					const providerOption = providerOptions.find((provider) => provider.id === providerId);
					if (!providerOption) {
						return;
					}

					try {
						await this.session.modelRuntime.logout(providerOption.id, {
							signal: AbortSignal.timeout(15_000),
						});
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
						await this.updateAvailableProviderCount();
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
						const message =
							providerOption.authType === "oauth"
								? `Logged out of ${providerOption.name}`
								: `Removed stored API key for ${providerOption.name}. Environment variables and models.json config are unchanged.`;
						this.showStatus(message);
					} catch (error: unknown) {
						if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
						const message = error instanceof Error ? error.message : String(error);
						this.showError(
							error instanceof CredentialSynchronizationError
								? `Credentials removed for ${providerOption.name}, but local model state could not be synchronized: ${message}`
								: `Logout failed: ${message}`,
						);
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
			);
			return { component: selector, focus: selector };
		});
	}

	private async refreshProviderAuthenticationCatalog(
		providerId: string,
		actionLabel: string,
		generation: number,
		lifecycleGeneration: number,
	): Promise<void> {
		const session = this.session;
		const controller = new AbortController();
		this.activeProviderAuthenticationController = controller;
		const timeout = setTimeout(
			InteractiveMode.handleProviderAuthenticationTimeout,
			15_000,
			this,
			controller,
			generation,
		);
		this.activeProviderAuthenticationTimeout = timeout;
		try {
			const result = await session.modelRuntime.refresh({ providers: [providerId], signal: controller.signal });
			if (
				this.session !== session ||
				this.activeProviderAuthenticationController !== controller ||
				this.providerAuthenticationGeneration !== generation ||
				this.tuiLifecycleGeneration !== lifecycleGeneration
			) {
				return;
			}
			// Retirement and cancellation also produce aborted results. Only the
			// current controller's deadline can report a timeout.
			if (controller.signal.aborted) {
				this.showWarning(`${actionLabel}, but its model catalog refresh timed out; using cached models.`);
			} else if (result.errors.size > 0) {
				this.showWarning(`${actionLabel}, but its model catalog could not be refreshed; using cached models.`);
			} else if (result.aborted) {
				return;
			}
			this.updateAvailableProviderCount();
			this.footer.invalidate();
			this.ui.requestRender();
		} catch (error: unknown) {
			if (
				this.session !== session ||
				this.activeProviderAuthenticationController !== controller ||
				this.providerAuthenticationGeneration !== generation ||
				this.tuiLifecycleGeneration !== lifecycleGeneration
			) {
				return;
			}
			this.showWarning(
				controller.signal.aborted
					? `${actionLabel}, but its model catalog refresh timed out; using cached models.`
					: `${actionLabel}, but its model catalog could not be refreshed: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			clearTimeout(timeout);
			if (
				this.activeProviderAuthenticationController === controller &&
				this.providerAuthenticationGeneration === generation
			) {
				this.activeProviderAuthenticationController = undefined;
				this.activeProviderAuthenticationTimeout = undefined;
			}
		}
	}

	private async completeProviderAuthentication(
		providerId: string,
		providerName: string,
		authType: "oauth" | "api_key",
		previousModel: Model<any> | undefined,
	): Promise<void> {
		this.cancelActiveProviderAuthentication();
		const generation = this.providerAuthenticationGeneration;
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		const actionLabel = authType === "oauth" ? `Logged in to ${providerName}` : `Saved API key for ${providerName}`;

		let selectedModel: Model<any> | undefined;
		let selectionError: string | undefined;
		if (isUnknownModel(previousModel)) {
			const availableModels = this.session.modelRuntime.getAvailableSnapshot();
			const providerModels = availableModels.filter((model) => model.provider === providerId);
			if (!hasDefaultModelProvider(providerId)) {
				selectionError = `${actionLabel}, but no default model is configured for provider "${providerId}". Use /model to select a model.`;
			} else if (providerModels.length === 0) {
				selectionError = `${actionLabel}, but no models are available for that provider. Use /model to select a model.`;
			} else {
				const defaultModelId = defaultModelPerProvider[providerId];
				selectedModel = providerModels.find((model) => model.id === defaultModelId);
				if (!selectedModel) {
					selectionError = `${actionLabel}, but its default model "${defaultModelId}" is not available. Use /model to select a model.`;
				} else {
					try {
						await this.session.setModel(selectedModel);
						if (
							this.providerAuthenticationGeneration !== generation ||
							this.tuiLifecycleGeneration !== lifecycleGeneration
						) {
							return;
						}
					} catch (error: unknown) {
						if (
							this.providerAuthenticationGeneration !== generation ||
							this.tuiLifecycleGeneration !== lifecycleGeneration
						) {
							return;
						}
						selectedModel = undefined;
						const errorMessage = error instanceof Error ? error.message : String(error);
						selectionError = `${actionLabel}, but selecting its default model failed: ${errorMessage}. Use /model to select a model.`;
					}
				}
			}
		}

		await this.updateAvailableProviderCount();
		if (
			this.providerAuthenticationGeneration !== generation ||
			this.tuiLifecycleGeneration !== lifecycleGeneration
		) {
			return;
		}
		this.footer.invalidate();
		this.updateEditorBorderColor();
		if (selectedModel) {
			this.showStatus(`${actionLabel}. Selected ${selectedModel.id}. Credentials saved to ${getAuthPath()}`);
			this.checkDaxnutsEasterEgg(selectedModel);
		} else {
			this.showStatus(`${actionLabel}. Credentials saved to ${getAuthPath()}`);
			if (selectionError) {
				this.showError(selectionError);
			} else {
			}
		}

		this.observeLifecyclePromise(
			this.refreshProviderAuthenticationCatalog(providerId, actionLabel, generation, lifecycleGeneration),
		);
	}

	private showAmbientAuthDialog(providerOption: AuthSelectorProvider): void {
		let dialog: LoginDialogComponent;
		const restoreEditor = () => {
			if (!this.releaseActiveLoginDialog(dialog)) return;
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		dialog = new LoginDialogComponent(
			this.ui,
			providerOption.id,
			() => restoreEditor(),
			providerOption.name,
			`${providerOption.name} setup`,
		);
		this.setActiveLoginDialog(dialog);
		dialog.showInfo(`${providerOption.method?.name ?? "Authentication"} is configured outside pi.`, [], true);

		this.editorContainer.clear();
		this.editorContainer.addChild(dialog);
		this.ui.setFocus(dialog);
		this.ui.requestRender();
	}

	private async showApiKeyLoginDialog(providerId: string, providerName: string): Promise<void> {
		const previousModel = this.session.model;

		const dialog = new LoginDialogComponent(
			this.ui,
			providerId,
			(_success, _message) => {
				// Completion handled below
			},
			providerName,
		);
		this.setActiveLoginDialog(dialog);

		if (providerId === "amazon-bedrock") {
			dialog.showDetails([
				theme.fg("text", "You can also use an AWS profile, IAM keys, or role-based credentials."),
				theme.fg("muted", "See:"),
				theme.fg("accent", `  ${path.join(getDocsPath(), "providers.md")}`),
			]);
		}

		this.editorContainer.clear();
		this.editorContainer.addChild(dialog);
		this.ui.setFocus(dialog);
		this.ui.requestRender();

		const restoreEditor = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		try {
			await this.loginProvider(dialog, providerId, "api_key");
			if (!this.releaseActiveLoginDialog(dialog)) return;
			restoreEditor();
			await this.completeProviderAuthentication(providerId, providerName, "api_key", previousModel);
		} catch (error: unknown) {
			if (this.activeLoginDialog === dialog) {
				this.activeLoginDialog = undefined;
				restoreEditor();
			} else if (dialog.signal.aborted) {
				return;
			}
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (error instanceof CredentialSynchronizationError) {
				this.showError(
					`Saved API key for ${providerName}, but local model state could not be synchronized: ${errorMsg}`,
				);
			} else if (errorMsg !== "Login cancelled") {
				this.showError(`Failed to save API key for ${providerName}: ${errorMsg}`);
			}
		}
	}

	private showAuthSelect(
		dialog: LoginDialogComponent,
		prompt: Extract<AuthPrompt, { type: "select" }>,
	): Promise<string> {
		this.cancelActiveAuthSelector();
		return new Promise((resolve, reject) => {
			let settled = false;
			let selector: ExtensionSelectorComponent;
			const restoreDialog = () => {
				this.editorContainer.clear();
				if (this.activeLoginDialog === dialog) {
					this.editorContainer.addChild(dialog);
					this.ui.setFocus(dialog);
					this.ui.requestRender();
				}
			};
			const finish = (selection: string | undefined) => {
				if (settled) return;
				settled = true;
				if (this.activeAuthSelector === selector) this.activeAuthSelector = undefined;
				selector.dispose();
				restoreDialog();
				if (selection === undefined) reject(new Error("Login cancelled"));
				else resolve(selection);
			};
			const labels = prompt.options.map((option) => option.label);
			selector = new ExtensionSelectorComponent(
				prompt.message,
				labels,
				(optionLabel) => {
					const id = prompt.options.find((option) => option.label === optionLabel)?.id;
					if (id) finish(id);
					else finish(undefined);
				},
				() => finish(undefined),
				{ tui: this.ui, initialIndex: authPromptDefaultIndex(prompt) },
			);
			this.activeAuthSelector = selector;
			this.editorContainer.clear();
			this.editorContainer.addChild(selector);
			this.ui.setFocus(selector);
			this.ui.requestRender();
		});
	}

	private async showAuthPrompt(dialog: LoginDialogComponent, prompt: AuthPrompt): Promise<string> {
		if (this.activeLoginDialog !== dialog) throw new Error("Login cancelled");
		if (prompt.signal?.aborted) throw new Error("Login cancelled");
		let response: Promise<string>;
		if (prompt.type === "select") {
			response = this.showAuthSelect(dialog, prompt);
		} else if (prompt.type === "manual_code") {
			response = dialog.showManualInput(prompt.message);
		} else {
			response = dialog.showPrompt(prompt.message, prompt.placeholder);
		}
		if (!prompt.signal) return response;
		const signal = prompt.signal;
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<string>((_resolve, reject) => {
			onAbort = () => {
				if (prompt.type === "select") this.cancelActiveAuthSelector();
				reject(new Error("Login cancelled"));
			};
			signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			return await Promise.race([response, aborted]);
		} finally {
			if (onAbort) signal.removeEventListener("abort", onAbort);
		}
	}

	private notifyAuthDialog(dialog: LoginDialogComponent, event: AuthEvent): void {
		if (this.activeLoginDialog !== dialog) return;
		if (event.type === "auth_url") {
			dialog.showAuth(event.url, event.instructions);
		} else if (event.type === "device_code") {
			dialog.showDeviceCode(event);
			dialog.showWaiting("Waiting for authentication...");
		} else if (event.type === "info") {
			dialog.showInfo(event.message, event.links);
		} else {
			dialog.showProgress(event.message);
		}
	}

	private async loginProvider(
		dialog: LoginDialogComponent,
		providerId: string,
		method: "api_key" | "oauth",
	): Promise<void> {
		await this.session.modelRuntime.login(providerId, method, {
			signal: dialog.signal,
			prompt: (prompt) => this.showAuthPrompt(dialog, prompt),
			notify: (event) => this.notifyAuthDialog(dialog, event),
		}, { agentName: APP_TITLE });
	}

	private async showLoginDialog(providerId: string, providerName: string): Promise<void> {
		const previousModel = this.session.model;
		const dialog = new LoginDialogComponent(this.ui, providerId, (_success, _message) => {}, providerName);
		this.setActiveLoginDialog(dialog);
		this.editorContainer.clear();
		this.editorContainer.addChild(dialog);
		this.ui.setFocus(dialog);
		this.ui.requestRender();

		const restoreEditor = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		try {
			await this.loginProvider(dialog, providerId, "oauth");
			if (!this.releaseActiveLoginDialog(dialog)) return;
			restoreEditor();
			await this.completeProviderAuthentication(providerId, providerName, "oauth", previousModel);
		} catch (error: unknown) {
			if (this.activeLoginDialog === dialog) {
				this.activeLoginDialog = undefined;
				restoreEditor();
			} else if (dialog.signal.aborted) {
				return;
			}
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (error instanceof CredentialSynchronizationError) {
				this.showError(
					`Logged in to ${providerName}, but local model state could not be synchronized: ${errorMsg}`,
				);
			} else if (errorMsg !== "Login cancelled") {
				this.showError(`Failed to login to ${providerName}: ${errorMsg}`);
			}
		} finally {
			dialog.clearAuthUrl();
		}
	}

	// =========================================================================
	// Command handlers
	// =========================================================================

	private async handleReloadCommand(): Promise<void> {
		if (this.session.isStreaming) {
			this.showWarning("Wait for the current response to finish before reloading.");
			return;
		}
		if (this.session.isCompacting) {
			this.showWarning("Wait for compaction to finish before reloading.");
			return;
		}
		const lifecycleGeneration = this.tuiLifecycleGeneration;

		this.resetExtensionUI();

		const reloadBox = new Container();
		const borderColor = (s: string) => theme.fg("border", s);
		reloadBox.addChild(new DynamicBorder(borderColor));
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(
			new Text(
				theme.fg("muted", "Reloading keybindings, extensions, skills, prompts, themes, and context files..."),
				1,
				0,
			),
		);
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(new DynamicBorder(borderColor));

		const previousEditor = this.editor;
		this.editorContainer.clear();
		this.editorContainer.addChild(reloadBox);
		this.ui.setFocus(reloadBox);
		this.ui.requestRender(true);
		await new Promise((resolve) => process.nextTick(resolve));
		if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;

		const dismissReloadBox = (editor: Component) => {
			this.editorContainer.clear();
			this.editorContainer.addChild(editor);
			this.ui.setFocus(editor);
			this.ui.requestRender();
		};

		let chatRestoredBeforeSessionStart = false;
		let reloadBoxDismissed = false;
		const restoreChatBeforeSessionStart = () => {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			if (chatRestoredBeforeSessionStart) {
				return;
			}
			this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
			this.outputPad = this.settingsManager.getOutputPad();
			this.rebuildChatFromMessages();
			chatRestoredBeforeSessionStart = true;
		};

		try {
			await this.session.reload({ beforeSessionStart: restoreChatBeforeSessionStart });
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			restoreChatBeforeSessionStart();
			this.keybindings.reload();
			const activeHeader = this.customHeader ?? this.builtInHeader;
			if (isExpandable(activeHeader)) {
				activeHeader.setExpanded(this.toolOutputExpanded);
			}
			setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
			await this.themeController.applyFromSettings();
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			this.applyRuntimeSettings();
			this.setupAutocompleteProvider();
			this.bindWorkerDock();
			const runner = this.session.extensionRunner;
			this.setupExtensionShortcuts(runner);
			this.showLoadedResources({
				force: false,
				showDiagnosticsWhenQuiet: true,
			});
			const savedImplicitProjectTrust = this.maybeSaveImplicitProjectTrustAfterReload();
			const modelsJsonError = this.session.modelRuntime.getError();
			if (modelsJsonError) {
				this.showError(`models.json error: ${modelsJsonError}`);
			}
			this.showStatus(
				savedImplicitProjectTrust
					? "Reloaded keybindings, extensions, skills, prompts, themes, and context files; saved project trust"
					: "Reloaded keybindings, extensions, skills, prompts, themes, and context files",
			);
			dismissReloadBox(this.editor as Component);
			reloadBoxDismissed = true;
		} catch (error) {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			if (!reloadBoxDismissed) {
				dismissReloadBox(previousEditor as Component);
			}
			this.showError(`Reload failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private async handleExportCommand(text: string): Promise<void> {
		const outputPath = this.getPathCommandArgument(text, "/export");
		const lifecycleGeneration = this.tuiLifecycleGeneration;

		try {
			if (outputPath?.endsWith(".jsonl")) {
				const filePath = this.session.exportToJsonl(outputPath);
				if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
				this.showStatus(`Session exported to: ${filePath}`);
			} else {
				const filePath = await this.session.exportToHtml(outputPath);
				if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
				this.showStatus(`Session exported to: ${filePath}`);
			}
		} catch (error: unknown) {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			this.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	private getPathCommandArgument(text: string, command: "/export" | "/import"): string | undefined {
		if (text === command) {
			return undefined;
		}
		if (!text.startsWith(`${command} `)) {
			return undefined;
		}

		const argsString = text.slice(command.length + 1).trimStart();
		if (!argsString) {
			return undefined;
		}

		const firstChar = argsString[0];
		if (firstChar === '"' || firstChar === "'") {
			const closingQuoteIndex = argsString.indexOf(firstChar, 1);
			if (closingQuoteIndex < 0) {
				return undefined;
			}
			return argsString.slice(1, closingQuoteIndex);
		}

		const firstWhitespaceIndex = argsString.search(WHITESPACE_CHARACTER_PATTERN);
		if (firstWhitespaceIndex < 0) {
			return argsString;
		}
		return argsString.slice(0, firstWhitespaceIndex);
	}

	private async handleImportCommand(text: string): Promise<void> {
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		const inputPath = this.getPathCommandArgument(text, "/import");
		if (!inputPath) {
			this.showError("Usage: /import <path.jsonl>");
			return;
		}

		const confirmed = await this.showExtensionConfirm("Import session", `Replace current session with ${inputPath}?`);
		if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
		if (!confirmed) {
			this.showStatus("Import cancelled");
			return;
		}

		try {
			this.clearStatusIndicator();
			const result = await this.runtimeHost.importFromJsonl(inputPath);
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			if (result.cancelled) {
				this.showStatus("Import cancelled");
				return;
			}
			this.showStatus(`Session imported from: ${inputPath}`);
		} catch (error: unknown) {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			if (error instanceof MissingSessionCwdError) {
				const selectedCwd = await this.promptForMissingSessionCwd(error);
				if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
				if (!selectedCwd) {
					this.showStatus("Import cancelled");
					return;
				}
				const result = await this.runtimeHost.importFromJsonl(inputPath, selectedCwd);
				if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
				if (result.cancelled) {
					this.showStatus("Import cancelled");
					return;
				}
				this.showStatus(`Session imported from: ${inputPath}`);
				return;
			}
			if (error instanceof SessionImportFileNotFoundError) {
				this.showError(`Failed to import session: ${error.message}`);
				return;
			}
			await this.handleFatalRuntimeError("Failed to import session", error);
		}
	}

	private async handleShareCommand(): Promise<void> {
		// Check if gh is available and logged in
		try {
			const authResult = this.getGitHubCliAuthStatus();
			if (authResult.status !== 0) {
				this.showError("GitHub CLI is not logged in. Run 'gh auth login' first.");
				return;
			}
		} catch {
			this.showError("GitHub CLI (gh) is not installed. Install it from https://cli.github.com/");
			return;
		}

		// Export to a temp file
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		const tmpFile = path.join(os.tmpdir(), "session.html");
		try {
			await this.session.exportToHtml(tmpFile);
		} catch (error: unknown) {
			if (lifecycleGeneration !== this.tuiLifecycleGeneration) {
				removeTemporaryShareFile(tmpFile);
				return;
			}
			this.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
			return;
		}
		if (lifecycleGeneration !== this.tuiLifecycleGeneration) {
			removeTemporaryShareFile(tmpFile);
			return;
		}

		// Show cancellable loader, replacing the editor
		const loader = new BorderedLoader(this.ui, theme, "Creating gist...");
		const loaderLifecycleGeneration = lifecycleGeneration;
		this.editorContainer.clear();
		this.editorContainer.addChild(loader);
		this.ui.setFocus(loader);
		this.ui.requestRender();

		const restoreEditor = () => {
			loader.dispose();
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			removeTemporaryShareFile(tmpFile);
		};

		// Create a secret gist asynchronously
		let proc: ReturnType<typeof spawn> | null = null;

		loader.onAbort = () => {
			proc?.kill();
			if (loaderLifecycleGeneration !== this.tuiLifecycleGeneration) {
				removeTemporaryShareFile(tmpFile);
				return;
			}
			restoreEditor();
			this.showStatus("Share cancelled");
		};

		try {
			const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve) => {
				proc = spawn("gh", ["gist", "create", "--public=false", tmpFile]);
				let stdout = "";
				let stderr = "";
				proc.stdout?.on("data", (data) => {
					stdout += data.toString();
				});
				proc.stderr?.on("data", (data) => {
					stderr += data.toString();
				});
				proc.on("close", (code) => resolve({ stdout, stderr, code }));
			});

			if (loader.signal.aborted) return;

			restoreEditor();

			if (result.code !== 0) {
				const errorMsg = result.stderr?.trim() || "Unknown error";
				this.showError(`Failed to create gist: ${errorMsg}`);
				return;
			}

			// Extract gist ID from the URL returned by gh
			// gh returns something like: https://gist.github.com/username/GIST_ID
			const gistUrl = result.stdout?.trim();
			const gistId = gistUrl?.split("/").pop();
			if (!gistId) {
				this.showError("Failed to parse gist ID from gh output");
				return;
			}

			// Create the preview URL
			const previewUrl = getShareViewerUrl(gistId);
			this.showStatus(`Share URL: ${previewUrl}\nGist: ${gistUrl}`);
		} catch (error: unknown) {
			if (!loader.signal.aborted) {
				restoreEditor();
				this.showError(`Failed to create gist: ${error instanceof Error ? error.message : "Unknown error"}`);
			}
		}
	}

	private getGitHubCliAuthStatus(): ReturnType<typeof spawnSync> {
		return spawnSync("gh", ["auth", "status"], { encoding: "utf-8" });
	}

	private async handleCopyCommand(options: { flashConfirmation?: boolean } = {}): Promise<void> {
		const text = this.session.getLastAssistantText();
		if (!text) {
			this.showError("No agent messages to copy yet.");
			return;
		}

		const lifecycleGeneration = this.tuiLifecycleGeneration;
		try {
			await this.copyTextToClipboard(text);
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			if (options.flashConfirmation) {
				this.renderer.flash("Copied!");
			} else {
				this.showStatus("Copied last agent message to clipboard");
			}
		} catch (error) {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private copyTextToClipboard(text: string): Promise<void> {
		return copyToClipboard(text);
	}

	private handleNameCommand(text: string): void {
		const name = text.replace(NAME_COMMAND_PREFIX_PATTERN, "").trim();
		if (!name) {
			const currentName = this.sessionManager.getSessionName();
			if (currentName) {
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(new Text(theme.fg("dim", `Session name: ${currentName}`), 1, 0));
			} else {
				this.showWarning("Usage: /name <name>");
			}
			this.ui.requestRender();
			return;
		}

		this.session.setSessionName(name);
		const sessionName = this.sessionManager.getSessionName();
		if (sessionName !== name) {
			this.showWarning(`Session name was normalized from ${JSON.stringify(name)} to ${JSON.stringify(sessionName)}`);
		}
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("dim", `Session name set: ${sessionName ?? name}`), 1, 0));
		this.ui.requestRender();
	}

	// One callback per InteractiveMode owner, reused by explicit settings dialogs.
	private readonly onToolResultBudgetSettingChange = (value: string): string => {
		this.handleToolResultBudgetCommand(value);
		const status = this.session.getToolResultBudgetStatus();
		return status.state === "disabled" ? "off" : String(status.budgetTokens ?? "unconfigured");
	};

	private readonly onAutoCompactionPercentageSettingChange = (value: string): void => {
		void this.handleAutoCompactionCommand(value);
	};

	private async handleAutoCompactionCommand(value: string): Promise<void> {
		try {
			const percentage = parseAutoCompactionPercentage(value);
			const model = this.session.model;
			if (!model) throw new Error("Select a model before configuring auto-compaction.");
			if (percentage !== "status") await this.session.setAutoCompactionPercentage(percentage);
			this.showStatus(formatAutoCompactionStatus(model.provider, model.id, model.contextWindow,
				this.settingsManager.getAutoCompactionPercentage(model.provider, model.id), this.session.autoCompactionEnabled));
			this.ui.requestRender();
		} catch (error) { this.showError(error instanceof Error ? error.message : String(error)); }
	}

	private handleToolResultBudgetCommand(value: string): void {
		try {
			const options = parseToolResultBudgetCommand(value);
			if (options !== "status") {
				this.session.configureToolResultBudget(options);
			}
			this.showStatus(formatToolResultBudgetStatus(this.session.getToolResultBudgetStatus()));
		} catch (error) { this.showError(error instanceof Error ? error.message : String(error)); }
	}

	private dismissInfoPanel(): void {
		if (this.infoPanelCancel && this.infoPanelCancel === this.activeExtensionCustomCancel) this.cancelActiveExtensionCustom();
	}

	private formatSessionInfo(): string {
		const stats = this.session.getSessionStats();
		const sessionName = this.sessionManager.getSessionName();
		const entries = this.sessionManager.getEntries();
		const cacheOverlap = computeCacheOverlapTotals(entries);
		const branch = this.sessionManager.getBranch();
		const turnProfile = getCacheTurnProfile(branch);
		const skillUsage = this.session.getSkillUsage(branch);
		const codexTrace = latestCodexRequestSummary(branch);

		// Cost/token totals per provider/model actually used (e.g. OpenRouter `auto`
		// resolves to a concrete responseModel). Usage without model attribution is
		// grouped separately so the breakdown reconciles with the session total.
		const usageBreakdown = getUsageCostBreakdown(entries);

		let info = `${theme.bold("Session Info")}\n\n`;
		if (sessionName) {
			info += `${theme.fg("dim", "Name:")} ${sessionName}\n`;
		}
		info += `${theme.fg("dim", "File:")} ${stats.sessionFile ?? "In-memory"}\n`;
		info += `${theme.fg("dim", "ID:")} ${stats.sessionId}\n\n`;
		info += `${theme.bold("Messages")}\n`;
		info += `${theme.fg("dim", "Total:")} ${stats.totalMessages}\n`;
		info += `${theme.fg("dim", "User:")} ${stats.userMessages}\n`;
		info += `${theme.fg("dim", "Assistant:")} ${stats.assistantMessages}\n`;
		info += `${theme.fg("dim", "Tools:")} ${stats.toolCalls} calls, ${stats.toolResults} results\n\n`;
		if (skillUsage.discovered) {
			info += `${theme.bold("Skills")} (current catalog and branch)\n`;
			info += `Base prompt: ${skillUsage.baseVisible ?? "unknown"} of ${skillUsage.discovered} skills listed\n`;
			info += `Expanded skill blocks: ${skillUsage.expandedBlocks}\n`;
			info += `Successful read calls: ${skillUsage.readCalls}, body previews: ${skillUsage.bodyPreviews}\n\n`;
		}
		info += `${theme.bold("Tokens")}\n`;
		// "Input" is the full prompt volume. With cache activity, split it into
		// cached (served from cache) vs uncached (everything else) - the only
		// provider-independent split. Cache writes, where reported, are a detail
		// of the uncached portion.
		const { input, cacheRead, cacheWrite, cacheUnreportedInput = 0 } = stats.tokens;
		const promptTokens = input + cacheRead + cacheWrite;
		info += `${theme.fg("dim", "Input:")} ${formatLocaleInteger(promptTokens)}\n`;
		const measuredPrompt = promptTokens - cacheUnreportedInput;
		if (cacheUnreportedInput > 0) info += `  ${theme.fg("dim", "Cache read unreported:")} ${formatLocaleInteger(cacheUnreportedInput)} input tokens\n`;
		if (measuredPrompt > 0 && (cacheRead > 0 || cacheWrite > 0)) {
			const hitRate = theme.fg("dim", `(${((cacheRead / measuredPrompt) * 100).toFixed(1)}%)`);
			info += `  ${theme.fg("dim", "Cached:")} ${formatLocaleInteger(cacheRead)} ${hitRate}\n`;
			const written =
				cacheWrite > 0 ? ` ${theme.fg("dim", `(${formatLocaleInteger(cacheWrite)} written to cache)`)}` : "";
			info += `  ${theme.fg("dim", "Uncached:")} ${formatLocaleInteger(input + cacheWrite - cacheUnreportedInput)}${written}\n`;
		}
		info += `${theme.fg("dim", "Output:")} ${formatLocaleInteger(stats.tokens.output)}\n`;
		info += `${theme.fg("dim", "Total:")} ${formatLocaleInteger(stats.tokens.total)}\n`;
		if (cacheOverlap.uncachedOverlapUpperBound > 0) {
			const turns = cacheOverlap.estimatedTurns === 1 ? "1 turn" : `${cacheOverlap.estimatedTurns} turns`;
			info += `${theme.fg("dim", "Uncached overlap upper bound:")} ${formatLocaleInteger(cacheOverlap.uncachedOverlapUpperBound)} tokens (${turns}; repeated content unverified)\n`;
		}
		if (codexTrace) info += `  Last Codex request: ${codexTrace}\n`;
		if (turnProfile) {
			info += `${theme.fg("dim", "Current branch, same-route follow-ups:")} ${turnProfile.count}\n`;
			info += `  Uncached input (tokens): median ${formatLocaleInteger(turnProfile.uncachedMedian)}, p95 ${formatLocaleInteger(turnProfile.uncachedP95)}\n`;
			info += `  Net prompt growth (tokens): median ${formatLocaleInteger(turnProfile.growthMedian)}\n`;
		}

		const astraUsage = formatAstraModeUsage(branch);
		if (astraUsage) info += `\n${theme.bold("Astra modes (current branch, parent responses)")}\n${astraUsage}`;

		if (stats.cost > 0) {
			info += `\n${theme.bold("Cost")}\n`;
			info += `${theme.fg("dim", "Total:")} $${stats.cost.toFixed(3)}`;
			if (usageBreakdown.length > 1) {
				for (const entry of usageBreakdown) {
					info += `\n  ${theme.fg("dim", `${entry.key}:`)} $${entry.cost.toFixed(3)} ${theme.fg("dim", `(${formatTokens(entry.tokens)} tokens)`)}`;
				}
			}
		}

		return info.trimEnd();
	}

	private handleSessionCommand(): Promise<void> {
		return this.showInfoPanel((tui, done) => new InteractionPanel(() => this.formatSessionInfo(), [], tui.terminal, done),
			{ anchor: "bottom-left", width: 88, maxHeight: "100%" });
	}

	private async showInfoPanel(create: (tui: TUI, done: () => void) => Component, overlayOptions: OverlayOptions): Promise<void> {
		if (this.activeExtensionCustomCancel || this.extensionSelector || this.extensionInput || this.extensionEditor || this.activeSelectorToken) return;
		const closed = this.showExtensionCustom<void>((tui, _theme, _bindings, done) => create(tui, done),
			{ overlay: true, overlayOptions });
		const cancel = this.activeExtensionCustomCancel;
		this.infoPanelCancel = cancel;
		try {
			await closed;
		} finally {
			if (this.infoPanelCancel === cancel) this.infoPanelCancel = undefined;
		}
	}

	private handleChangelogCommand(): void {
		const changelogPath = getChangelogPath();
		const allEntries = parseChangelog(changelogPath);

		const changelogMarkdown =
			allEntries.length > 0
				? allEntries
						.reverse()
						.map((e) => normalizeChangelogLinks(e.content, e))
						.join("\n\n")
				: "No changelog entries found.";

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder());
		this.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", "What's New")), 1, 0));
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Markdown(changelogMarkdown, 1, 1, this.getMarkdownThemeWithSettings()));
		this.chatContainer.addChild(new DynamicBorder());
		this.ui.requestRender();
	}

	/**
	 * Get capitalized display string for an app keybinding action.
	 */
	private getAppKeyDisplay(action: AppKeybinding): string {
		return keyDisplayText(action);
	}

	/**
	 * Get capitalized display string for an editor keybinding action.
	 */
	private getEditorKeyDisplay(action: Keybinding): string {
		return keyDisplayText(action);
	}

	private handleHotkeysCommand(): void {
		// Navigation keybindings
		const cursorUp = this.getEditorKeyDisplay("tui.editor.cursorUp");
		const cursorDown = this.getEditorKeyDisplay("tui.editor.cursorDown");
		const cursorLeft = this.getEditorKeyDisplay("tui.editor.cursorLeft");
		const cursorRight = this.getEditorKeyDisplay("tui.editor.cursorRight");
		const cursorWordLeft = this.getEditorKeyDisplay("tui.editor.cursorWordLeft");
		const cursorWordRight = this.getEditorKeyDisplay("tui.editor.cursorWordRight");
		const cursorLineStart = this.getEditorKeyDisplay("tui.editor.cursorLineStart");
		const cursorLineEnd = this.getEditorKeyDisplay("tui.editor.cursorLineEnd");
		const jumpForward = this.getEditorKeyDisplay("tui.editor.jumpForward");
		const jumpBackward = this.getEditorKeyDisplay("tui.editor.jumpBackward");
		const pageUp = this.getEditorKeyDisplay("tui.editor.pageUp");
		const pageDown = this.getEditorKeyDisplay("tui.editor.pageDown");

		// Editing keybindings
		const submit = this.getEditorKeyDisplay("tui.input.submit");
		const newLine = this.getEditorKeyDisplay("tui.input.newLine");
		const deleteWordBackward = this.getEditorKeyDisplay("tui.editor.deleteWordBackward");
		const deleteWordForward = this.getEditorKeyDisplay("tui.editor.deleteWordForward");
		const deleteToLineStart = this.getEditorKeyDisplay("tui.editor.deleteToLineStart");
		const deleteToLineEnd = this.getEditorKeyDisplay("tui.editor.deleteToLineEnd");
		const yank = this.getEditorKeyDisplay("tui.editor.yank");
		const yankPop = this.getEditorKeyDisplay("tui.editor.yankPop");
		const undo = this.getEditorKeyDisplay("tui.editor.undo");
		const tab = this.getEditorKeyDisplay("tui.input.tab");

		// App keybindings
		const interrupt = this.getAppKeyDisplay("app.interrupt");
		const clear = this.getAppKeyDisplay("app.clear");
		const exit = this.getAppKeyDisplay("app.exit");
		const suspend = this.getAppKeyDisplay("app.suspend");
		const cycleThinkingLevel = this.getAppKeyDisplay("app.thinking.cycle");
		const cycleModelForward = this.getAppKeyDisplay("app.model.cycleForward");
		const selectModel = this.getAppKeyDisplay("app.model.select");
		const expandTools = this.getAppKeyDisplay("app.tools.expand");
		const toggleThinking = this.getAppKeyDisplay("app.thinking.toggle");
		const externalEditor = this.getAppKeyDisplay("app.editor.external");
		const cycleModelBackward = this.getAppKeyDisplay("app.model.cycleBackward");
		const copyMessage = this.getAppKeyDisplay("app.message.copy");
		const followUp = this.getAppKeyDisplay("app.message.followUp");
		const dequeue = this.getAppKeyDisplay("app.message.dequeue");
		const pasteImage = this.getAppKeyDisplay("app.clipboard.pasteImage");

		let hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
| \`${cursorUp}\` / \`${cursorDown}\` / \`${cursorLeft}\` / \`${cursorRight}\` | Move cursor / browse history |
| \`${cursorWordLeft}\` / \`${cursorWordRight}\` | Move by word |
| \`${cursorLineStart}\` | Start of line |
| \`${cursorLineEnd}\` | End of line |
| \`${jumpForward}\` | Jump forward to character |
| \`${jumpBackward}\` | Jump backward to character |
| \`${pageUp}\` / \`${pageDown}\` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| \`${submit}\` | Send message |
| \`${newLine}\` | New line${process.platform === "win32" ? " (Ctrl+Enter on Windows Terminal)" : ""} |
| \`${deleteWordBackward}\` | Delete word backwards |
| \`${deleteWordForward}\` | Delete word forwards |
| \`${deleteToLineStart}\` | Delete to start of line |
| \`${deleteToLineEnd}\` | Delete to end of line |
| \`${yank}\` | Paste the most-recently-deleted text |
| \`${yankPop}\` | Cycle through the deleted text after pasting |
| \`${undo}\` | Undo |

**Other**
| Key | Action |
|-----|--------|
| \`${tab}\` | Path completion / accept autocomplete |
| \`${interrupt}\` | Cancel autocomplete / abort streaming |
| \`${clear}\` | Clear editor (first) / exit (second) |
| \`${exit}\` | Exit (when editor is empty) |
| \`${suspend}\` | Suspend to background |
| \`${cycleThinkingLevel}\` | Cycle thinking level |
| \`${cycleModelForward}\` / \`${cycleModelBackward}\` | Cycle models |
| \`${selectModel}\` | Open model selector |
| \`${expandTools}\` | Toggle tool output expansion |
| \`${toggleThinking}\` | Toggle thinking block visibility |
| \`${externalEditor}\` | Edit message in external editor |
| \`${copyMessage}\` | Copy last assistant message |
| \`${followUp}\` | Queue follow-up message |
| \`${dequeue}\` | Restore queued messages |
| \`${pasteImage}\` | Paste image or text from clipboard |
| \`/\` | Slash commands |
| \`!\` | Run shell command (PowerShell 7 in sandbox, Bash on host) |
| \`!!\` | Run shell command (excluded from context) |
`;

		// Add extension-registered shortcuts
		const extensionRunner = this.session.extensionRunner;
		const shortcuts = extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig());
		if (shortcuts.size > 0) {
			hotkeys += `
**Extensions**
| Key | Action |
|-----|--------|
`;
			for (const [key, shortcut] of shortcuts) {
				const description = shortcut.description ?? shortcut.extensionPath;
				const keyDisplay = formatKeyText(key, { capitalize: true });
				hotkeys += `| \`${keyDisplay}\` | ${description} |\n`;
			}
		}

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder());
		this.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", "Keyboard Shortcuts")), 1, 0));
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Markdown(hotkeys.trim(), 1, 1, this.getMarkdownThemeWithSettings()));
		this.chatContainer.addChild(new DynamicBorder());
		this.ui.requestRender();
	}

	private async handleClearCommand(): Promise<void> {
		this.cancelAudioDraft(); this.clipboardAbort?.abort(); this.imageSubmissionRecovery = undefined; this.imageDraft.clear();
		const lifecycleGeneration = this.tuiLifecycleGeneration;
		this.clearStatusIndicator();
		try {
			const result = await this.runtimeHost.newSession();
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			if (result.cancelled) {
				return;
			}
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new Text(`${theme.fg("accent", "✓ New session started")}`, 1, 1));
			this.ui.requestRender();
		} catch (error: unknown) {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			await this.handleFatalRuntimeError("Failed to create session", error);
		}
	}

	private handleDebugCommand(): void {
		const width = this.ui.terminal.columns;
		const height = this.ui.terminal.rows;
		const allLines = this.ui.render(width);

		const debugLogPath = getDebugLogPath();
		const debugData = [
			`Debug output at ${new Date().toISOString()}`,
			`Terminal: ${width}x${height}`,
			`Total lines: ${allLines.length}`,
			"",
			"=== All rendered lines with visible widths ===",
			...allLines.map((line, idx) => {
				const vw = visibleWidth(line);
				const escaped = JSON.stringify(line);
				return `[${idx}] (w=${vw}) ${escaped}`;
			}),
			"",
			"=== Agent messages (JSONL) ===",
			...this.session.messages.map((msg) => JSON.stringify(msg)),
			"",
		].join("\n");

		fs.mkdirSync(path.dirname(debugLogPath), { recursive: true });
		fs.writeFileSync(debugLogPath, debugData);

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(
			new Text(`${theme.fg("accent", "✓ Debug log written")}\n${theme.fg("muted", debugLogPath)}`, 1, 1),
		);
		this.ui.requestRender();
	}

	private handleArminSaysHi(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new ArminComponent(this.ui));
		this.ui.requestRender();
	}

	private handleDementedDelves(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new EarendilAnnouncementComponent());
		this.ui.requestRender();
	}

	private handleDaxnuts(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DaxnutsComponent(this.ui));
		this.ui.requestRender();
	}

	private checkDaxnutsEasterEgg(model: { provider: string; id: string }): void {
		if (model.provider === "opencode" && model.id.toLowerCase().includes("kimi-k2.5")) {
			this.handleDaxnuts();
		}
	}

	private async handleBashCommand(command: string, excludeFromContext = false): Promise<void> {
		const extensionRunner = this.session.extensionRunner;
		const lifecycleGeneration = this.tuiLifecycleGeneration;

		// Host-only Bash hooks cannot intercept the sandbox's PowerShell entry.
		let eventResult: Awaited<ReturnType<typeof extensionRunner.emitUserBash>>;
		try {
			if (this.session.settingsManager.getExecutionEnvironment() !== "sandbox") eventResult = await extensionRunner.emitUserBash({
				type: "user_bash",
				command,
				excludeFromContext,
				cwd: this.sessionManager.getCwd(),
			});
		} catch (error) {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;
			throw error;
		}
		if (this.tuiLifecycleGeneration !== lifecycleGeneration) return;

		// If extension returned a full result, use it directly
		if (eventResult?.result) {
			const result = eventResult.result;

			// Create UI component for display
			const bashComponent = new BashExecutionComponent(command, this.ui, excludeFromContext, this.outputPad);
			this.bashComponent = bashComponent;
			if (this.session.isStreaming) {
				this.pendingMessagesContainer.addChild(bashComponent);
				this.pendingBashComponents.push(bashComponent);
			} else {
				this.chatContainer.addChild(bashComponent);
			}

			// Show output and complete
			if (result.output) {
				bashComponent.appendOutput(result.output);
				this.chatContainer.invalidateViewportChild(bashComponent);
			}
			bashComponent.setComplete(
				result.exitCode,
				result.cancelled,
				result.truncated ? ({ truncated: true, content: result.output } as TruncationResult) : undefined,
				result.fullOutputPath,
			);
			this.chatContainer.invalidateViewportChild(bashComponent);

			// Record the result in session
			this.session.recordBashResult(command, result, { excludeFromContext });
			if (this.bashComponent === bashComponent) this.bashComponent = undefined;
			this.ui.requestRender();
			return;
		}

		// Normal execution path (possibly with custom operations)
		const isDeferred = this.session.isStreaming;
		const bashComponent = new BashExecutionComponent(command, this.ui, excludeFromContext, this.outputPad);
		this.bashComponent = bashComponent;

		if (isDeferred) {
			// Show in pending area when agent is streaming
			this.pendingMessagesContainer.addChild(bashComponent);
			this.pendingBashComponents.push(bashComponent);
		} else {
			// Show in chat immediately when agent is idle
			this.chatContainer.addChild(bashComponent);
		}
		this.ui.requestRender();

		try {
			const result = await this.session.executeShellCommand(
				command,
				(chunk) => {
					if (
						this.tuiLifecycleGeneration === lifecycleGeneration &&
						this.bashComponent === bashComponent
					) {
						bashComponent.appendOutput(chunk);
						this.chatContainer.invalidateViewportChild(bashComponent);
						this.ui.requestRender();
					}
				},
				{ excludeFromContext, operations: eventResult?.operations },
			);

			if (this.tuiLifecycleGeneration !== lifecycleGeneration) {
				if (this.bashComponent === bashComponent) this.bashComponent = undefined;
				return;
			}
			if (this.bashComponent === bashComponent) {
				bashComponent.setComplete(
					result.exitCode,
					result.cancelled,
					result.truncated ? ({ truncated: true, content: result.output } as TruncationResult) : undefined,
					result.fullOutputPath,
				);
				this.chatContainer.invalidateViewportChild(bashComponent);
			}
		} catch (error) {
			if (this.tuiLifecycleGeneration !== lifecycleGeneration) {
				if (this.bashComponent === bashComponent) this.bashComponent = undefined;
				return;
			}
			if (this.bashComponent === bashComponent) {
				bashComponent.setComplete(undefined, false, undefined, undefined, true);
				this.chatContainer.invalidateViewportChild(bashComponent);
			}
			this.showError(`Command failed: ${error instanceof Error ? error.message : "Unknown error"}`);
		}

		if (this.bashComponent === bashComponent) this.bashComponent = undefined;
		this.ui.requestRender();
	}

	private async handleCompactCommand(customInstructions?: string): Promise<void> {
		this.clearStatusIndicator();

		try {
			await this.session.compact(customInstructions);
		} catch {
			// Ignore, will be emitted as an event
		}
	}

	async stop(): Promise<void> {
		this.resumeListCache = undefined;
		if (this.stopCompleted === true) return;
		const activeOperation = this.stopOperation;
		if (activeOperation !== undefined) {
			await activeOperation;
			return;
		}
		this.invalidateInitialization();
		this.tuiLifecycleGeneration++;
		this.markdownLinks?.retire();
		this.codePaintQueue?.retire();
		this.clipboardAbort?.abort();
		this.cancelAudioDraft();
		this.imageSubmissionRecovery = undefined;
		this.imageDraft?.clear();
		const operation = Promise.resolve().then(() => this.performStop());
		this.stopOperation = operation;
		try {
			await operation;
		} finally {
			if (this.stopOperation === operation) this.stopOperation = undefined;
			this.stopCompleted = true;
		}
	}

	private async performStop(): Promise<void> {
		this.retryCandidate = undefined;
		this.clearCacheOverlapCursor();
		this.workerDock?.dispose();
		this.programStatus?.dispose();
		let cleanupError: unknown;
		let cleanupFailed = false;
		// One synchronous collector per stop operation, never per render/update.
		// A failed owner must not prevent unrelated owners or the terminal from releasing.
		const release = <T>(owner: T, cleanup: (this: T) => void): void => {
			try {
				cleanup.call(owner);
			} catch (error) {
				cleanupError = cleanupFailed ? cleanupError : error;
				cleanupFailed = true;
			}
		};
		this.runtimeHost.setBeforeSessionInvalidate?.(undefined);
		this.runtimeHost.setRebindSession?.(undefined);
		release(this, this.closeExtensionUiContext);
		release(this, this.clearToolResultDiscoveries);
		offThemeChange(this.handleThemeChange);
		this.runtimeHost.cancelPendingReplacements?.();
		this.bashComponent = undefined;
		release(this, this.cancelActiveSuspend);
		release(this, this.cancelActiveLoginDialog);
		release(this, this.cancelActiveProviderAuthentication);
		release(this, this.cancelActiveStartupModelRefresh);
		release(this, this.cancelActiveStartupDiagnostics);
		release(this, this.cancelActiveModelLookup);
		release(this, this.cancelActiveExtensionCustom);
		release(this, this.cancelExtensionDialogs);
		release(this, this.disposeActiveSelector);
		release(this, this.releaseExtensionUiOwners);
		try {
			if (this.settingsManager.getShowTerminalProgress()) this.ui.terminal.setProgress(false);
		} catch (error) {
			if (!cleanupFailed && !(this.terminalDisconnected && isDeadTerminalError(error))) {
				cleanupFailed = true; cleanupError = error;
			}
		}
		release(this, this.clearStatusIndicator);
		release(this.themeController, this.themeController.disableAutoSync);
		release(this, this.clearExtensionTerminalInputListeners);
		release(this.footer, this.footer.dispose);
		release(this.footerDataProvider, this.footerDataProvider.dispose);
		const unsubscribe = this.unsubscribe;
		this.unsubscribe = undefined;
		if (unsubscribe) {
			release(this, unsubscribe);
		}
		try { await this.closeCodePaintQueue(); }
		catch (error) { if (!cleanupFailed) { cleanupFailed = true; cleanupError = error; } }
		try {
			if (this.isInitialized) {
				await this.stopInteractiveTui();
			} else {
				await this.ui.dispose({ preserveScreen: true });
			}
		} catch (error) {
			if (!cleanupFailed) {
				cleanupFailed = true; cleanupError = error;
			}
		} finally {
			this.isInitialized = false;
		}
		try {
			this.unregisterSignalHandlers();
		} catch (error) {
			cleanupError = cleanupFailed ? cleanupError : error;
			cleanupFailed = true;
		}
		if (cleanupFailed) throw cleanupError;
	}
}

// Only the error path constructs this bounded presentation; full diagnostics still
// reach ExtensionRunner error subscribers. No text-based suppression or registry.
function renderToolHookDiagnostic(message: CustomMessage<unknown>, options: { expanded: boolean }): Text {
	const details = message.details as { callId: string; extension: string; diagnostic: string };
	const summary = `Hook diagnostic for tool call ${details.callId} (${details.extension}); expand tools for details`;
	const text = options.expanded ? `${summary}\n${details.diagnostic}` : summary;
	return new Text(theme.fg("dim", text.replace(TOOL_HOOK_DIAGNOSTIC_CONTROL_PATTERN, "?")), 1, 0);
}
