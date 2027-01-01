import { autoCompactionSettingKey, DEFAULT_AUTO_COMPACTION_PERCENTAGE, DEFAULT_COMPACTION_KEEP_RECENT_TOKENS, isAutoCompactionPercentage, type ThinkingLevel } from "@super-pi/agent-core";
import type { Transport } from "@super-pi/ai";
import type { TuiMode as RendererTuiMode, ScrollViewScrollbar } from "@super-pi/tui";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "fs";
import { dirname, join } from "path";
import lockfile from "proper-lockfile";
import { CONFIG_DIR_NAME, getAgentDir, getConfigDir } from "../config.ts";
import { writeTextFileAtomically } from "../utils/atomic-file.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { setOwnProperty } from "../utils/record.ts";
import { waitSynchronously } from "../utils/sync-wait.ts";
import { stripBom } from "../utils/text.ts";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS, parseHttpIdleTimeoutMs } from "./http-dispatcher.ts";
import { parseSandboxNetwork, type SandboxNetwork } from "./sandbox/network-policy.ts";
import { assertPermissionMode, isHostPermissionMode } from "./permission-mode.ts";
import type { RequestImageSettings } from "./request-image-budget.ts";
const EMPTY_IMAGE_REQUEST_SETTINGS: RequestImageSettings = Object.freeze({});

export interface CompactionSettings {
	enabled?: boolean; // default: true
	reserveTokens?: number; // default: 16384
	keepRecentTokens?: number; // default: 20000
}

export interface BranchSummarySettings {
	reserveTokens?: number; // default: 16384 (tokens reserved for prompt + LLM response)
	maxTokens?: number; // default: 2048 (provider summary output allowance)
	skipPrompt?: boolean; // default: false - when true, skips "Summarize branch?" prompt and defaults to no summary
}

export interface ProviderRetrySettings {
	timeoutMs?: number; // SDK/provider request timeout in milliseconds
	maxRetries?: number; // SDK/provider retry attempts
	maxRetryDelayMs?: number; // default: 60000 (max server-requested delay before failing)
}

export interface RetrySettings {
	enabled?: boolean; // default: true
	maxRetries?: number; // default: 6
	baseDelayMs?: number; // default: 2000 (exponential backoff capped at 30s: 2s, 4s, 8s, 16s, 30s, 30s)
	provider?: ProviderRetrySettings;
}

export type TuiMode = RendererTuiMode;
export type FullscreenExitOutput = "transcript" | "resume-hint";

export interface TerminalSettings {
	showImages?: boolean; // default: true (only relevant if terminal supports images)
	imageWidthCells?: number; // default: 60 (preferred inline image width in terminal cells)
	/** @deprecated Ignored: the fullscreen renderer repaints the whole viewport. */
	clearOnShrink?: boolean;
	showTerminalProgress?: boolean; // default: false (OSC 9;4 terminal progress indicators)
}

export interface ImageSettings {
	autoResize?: boolean; // default: true (resize images to 2000x2000 max for better model compatibility)
	blockImages?: boolean; // default: false - when true, prevents all images from being sent to LLM providers
	requestBudget?: RequestImageSettings; // Full-history openai-completions request views; base64 byte units.
}

export interface ToolResultPresentationSettings {
	/** Explicit opt-in. Missing, false, and malformed values remain disabled. */
	enabled?: boolean;
	/** Required positive safe integer when enabled; no production default is selected. */
	budgetTokens?: number;
}

export interface ThinkingBudgetsSettings {
	minimal?: number;
	low?: number;
	medium?: number;
	high?: number;
}

export type MermaidRenderingMode = "off" | "final" | "streaming";

export interface MarkdownSettings {
	codeBlockIndent?: string; // default: "  "
	showLinkUrls?: boolean; // default: false
	mermaid?: MermaidRenderingMode; // default: "streaming"
}

export interface WarningSettings {
	anthropicExtraUsage?: boolean; // default: true
}

export type DefaultProjectTrust = "ask" | "always" | "never";

export type TransportSetting = Transport;

export interface PowerShellStatusSettings {
	/** Discovery policy version that established this persisted path. */
	trustVersion?: 1;
	/** Last executable selected or confirmed by discovery. */
	path?: string;
	/** Whether PowerShell should be offered without an explicit re-enable. */
	available: boolean;
	/** Whether the executable was confirmed by a successful command or probe. */
	verified: boolean;
	/** Explicit powershellPath value in effect when this status was recorded. */
	configuredPath?: string;
	source?: "configured" | "path-pwsh" | "standard-pwsh" | "path-windows-powershell" | "system-windows-powershell";
	version?: string;
	edition?: string;
}

/**
 * Package source for npm/git packages.
 * - String form: load all resources from the package
 * - Object form: filter which resources to load
 * - autoload=false: start empty and only apply explicit resource patterns
 */
export type PackageSource =
	| string
	| {
			source: string;
			autoload?: boolean;
			extensions?: string[];
			skills?: string[];
			prompts?: string[];
			themes?: string[];
	  };

export interface Settings {
	/** Startup preference only. Host execution always requires fresh session consent. */
	permissionMode?: import("./permission-mode.ts").SessionPermissionMode;
	/** Global-only execution environment. Legacy settings require explicit migration. */
	executionEnvironment?: "sandbox" | "trusted-host";
	/** Global-only operation rules; project files cannot grant host capabilities. */
	executionPermissions?: import("./execution-policy.ts").ExecutionPermissions;
	lastChangelogVersion?: string;
	lastUpdateNotificationVersion?: string;
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: ThinkingLevel;
	modelThinkingLevels?: Record<string, ThinkingLevel>; // Per-model defaults keyed by provider/modelId
	/** Global-only occupancy percentages keyed by escaped provider/model identity. */
	modelAutoCompactionPercentages?: Record<string, number>;
	transport?: TransportSetting; // default: "auto"
	steeringMode?: "all" | "one-at-a-time";
	followUpMode?: "all" | "one-at-a-time";
	theme?: string;
	compaction?: CompactionSettings;
	branchSummary?: BranchSummarySettings;
	retry?: RetrySettings;
	hideThinkingBlock?: boolean;
	showCacheMissNotices?: boolean; // default: false - show length-only cache overlap estimates (legacy setting key)
	externalEditor?: string; // Command for Ctrl+G external editor; takes precedence over VISUAL/EDITOR
	shellPath?: string; // Custom shell path (e.g., for Cygwin users on Windows); supports leading ~ expansion
	powershellPath?: string; // Trusted global PowerShell executable path; project settings cannot override it
	sandboxToolchains?: { include?: string[]; exclude?: string[] }; // Global-only exceptions to automatic host PATH discovery
	sandboxNetwork?: SandboxNetwork; // Global-only MXC network policy; disabled by default
	powershellStatus?: PowerShellStatusSettings; // Global persisted discovery/availability state
	quietStartup?: boolean;
	defaultProjectTrust?: DefaultProjectTrust; // default: "ask"; global setting only
	shellCommandPrefix?: string; // Prefix prepended to every bash command (e.g., "shopt -s expand_aliases" for alias support)
	npmCommand?: string[]; // Command used for npm package lookup/install operations, argv-style (e.g., ["mise", "exec", "node@20", "--", "npm"])
	collapseChangelog?: boolean; // Show condensed changelog after update (use /changelog for full)
	enableInstallTelemetry?: boolean; // default: true - anonymous version/update ping after changelog-detected updates
	enableAnalytics?: boolean; // default: false - opt-in analytics data sharing
	trackingId?: string; // analytics tracking identifier, generated when analytics is enabled
	packages?: PackageSource[]; // Array of npm/git package sources (string or object with filtering)
	extensions?: string[]; // Array of local extension file paths or directories
	skills?: string[]; // Array of local skill file paths or directories
	prompts?: string[]; // Array of local prompt template paths or directories
	themes?: string[]; // Array of local theme file paths or directories
	enableSkillCommands?: boolean; // default: true - register skills as /skill:name commands
	terminal?: TerminalSettings;
	images?: ImageSettings;
	toolResultPresentation?: ToolResultPresentationSettings;
	evidenceLedger?: { enabled?: boolean }; // default false; built-in local text only
	enabledModels?: string[]; // Model patterns for cycling (same format as --models CLI flag)
	defaultTools?: string[]; // Initial built-in tool selection
	doubleEscapeAction?: "fork" | "tree" | "none"; // Action for double-escape with empty editor (default: "tree")
	treeFilterMode?: "default" | "no-tools" | "user-only" | "labeled-only" | "all"; // Default filter when opening /tree
	thinkingBudgets?: ThinkingBudgetsSettings; // Custom token budgets for thinking levels
	editorPaddingX?: number; // Horizontal padding for input editor (default: 0)
	outputPad?: 0 | 1; // Horizontal padding for transcript messages, tools and commands (default: 1)
	autocompleteMaxVisible?: number; // Max visible items in autocomplete dropdown (default: 5)
	showHardwareCursor?: boolean; // Show terminal cursor while still positioning it for IME
	markdown?: MarkdownSettings;
	warnings?: WarningSettings;
	sessionDir?: string; // Custom session storage directory (same format as --session-dir CLI flag)
	httpProxy?: string; // Proxy URL applied as HTTP_PROXY and HTTPS_PROXY for Pi-managed HTTP clients
	httpIdleTimeoutMs?: number; // HTTP header/body idle timeout in milliseconds; 0 disables it
	websocketConnectTimeoutMs?: number; // WebSocket connect/open handshake timeout in milliseconds; 0 disables it
	/** @deprecated Ignored: the interactive TUI always uses the fullscreen renderer. */
	tuiMode?: TuiMode;
	/** @deprecated Ignored: exiting restores the terminal and prints only the resume hint. */
	fullscreenExitOutput?: FullscreenExitOutput;
	fullscreenScrollbar?: ScrollViewScrollbar; // default: "auto"
}

function isMergeableObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMergeObjects(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
	const result = { ...base };

	for (const key of Object.keys(overrides)) {
		const overrideValue = overrides[key];
		if (overrideValue === undefined) {
			continue;
		}

		const baseValue = base[key];
		setOwnProperty(
			result,
			key,
			isMergeableObject(baseValue) && isMergeableObject(overrideValue)
				? deepMergeObjects(baseValue, overrideValue)
				: overrideValue,
		);
	}

	return result;
}

/** Deep merge settings: project/overrides take precedence, nested objects merge recursively */
function deepMergeSettings(base: Settings, overrides: Settings): Settings {
	return deepMergeObjects(base as Record<string, unknown>, overrides as Record<string, unknown>) as Settings;
}

function parseTimeoutSetting(value: unknown, settingName: string): number | undefined {
	const timeoutMs = parseHttpIdleTimeoutMs(value);
	if (timeoutMs !== undefined) {
		return timeoutMs;
	}
	if (value !== undefined) {
		throw new Error(`Invalid ${settingName} setting: ${String(value)}`);
	}
	return undefined;
}

export type SettingsScope = "global" | "project";

export interface SettingsManagerCreateOptions {
	projectTrusted?: boolean;
}

export interface SettingsStorage {
	/** File-backed owners pin project identity across extension reloads. */
	assertProjectIdentity?(): void;
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
}

export interface SettingsError {
	scope: SettingsScope;
	path?: string;
	error: Error;
}

type SettingsPaths = Partial<Record<SettingsScope, string>>;
const SETTINGS_FILE_WRITE_OPTIONS = { mode: 0o600, preserveExistingMode: true } as const;

function toSettingsError(scope: SettingsScope, error: unknown, path?: string): SettingsError {
	return {
		scope,
		...(path ? { path } : {}),
		error: error instanceof Error ? error : new Error(String(error)),
	};
}

export class FileSettingsStorage implements SettingsStorage {
	private globalSettingsPath: string;
	private projectSettingsPath: string;
	private readonly projectRoot: string;
	private projectCanonical: string | undefined;
	private projectDevice: bigint | undefined;
	private projectInode: bigint | undefined;

	constructor(cwd: string, agentDir: string) {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		this.projectRoot = resolvedCwd;
		this.globalSettingsPath = join(getConfigDir(resolvedAgentDir), "settings.json");
		this.projectSettingsPath = join(resolvedCwd, CONFIG_DIR_NAME, "config", "settings.json");
	}

	assertProjectIdentity(): void {
		let canonical: string, directory;
		try { canonical = realpathSync.native(this.projectRoot); directory = statSync(canonical, { bigint: true }); }
		catch (cause) { throw new Error("[SHELL_CWD_CHANGED] Trusted project directory is unavailable; reload refused.", { cause }); }
		if (!directory.isDirectory() || (this.projectCanonical !== undefined &&
			(canonical !== this.projectCanonical || directory.dev !== this.projectDevice || directory.ino !== this.projectInode))) {
			throw new Error("[SHELL_CWD_CHANGED] Trusted project directory changed; reload requires a new trust owner.");
		}
		if (this.projectCanonical === undefined) {
			this.projectCanonical = canonical; this.projectDevice = directory.dev; this.projectInode = directory.ino;
		}
	}

	private acquireLockSyncWithRetry(path: string): () => void {
		const maxAttempts = 10;
		const delayMs = 20;
		let lastError: unknown;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				return lockfile.lockSync(path, { realpath: false });
			} catch (error) {
				const code =
					typeof error === "object" && error !== null && "code" in error
						? String((error as { code?: unknown }).code)
						: undefined;
				if (code !== "ELOCKED" || attempt === maxAttempts) {
					throw error;
				}
				lastError = error;
				waitSynchronously(delayMs);
			}
		}

		throw (lastError as Error) ?? new Error("Failed to acquire settings lock");
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		if (scope === "project") this.assertProjectIdentity();
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const dir = dirname(path);

		let release: (() => void) | undefined;
		try {
			// Only create directory and lock if file exists or we need to write
			const fileExists = existsSync(path);
			if (fileExists) {
				release = this.acquireLockSyncWithRetry(path);
			}
			const current = fileExists ? readFileSync(path, "utf-8") : undefined;
			const next = fn(current);
			if (next !== undefined) {
				// Only create directory when we actually need to write
				if (!existsSync(dir)) {
					mkdirSync(dir, { recursive: true });
				}
				if (!release) {
					release = this.acquireLockSyncWithRetry(path);
				}
				writeTextFileAtomically(path, next, SETTINGS_FILE_WRITE_OPTIONS);
			}
		} finally {
			if (release) {
				release();
			}
		}
	}
}

export class InMemorySettingsStorage implements SettingsStorage {
	private global: string | undefined;
	private project: string | undefined;

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const current = scope === "global" ? this.global : this.project;
		const next = fn(current);
		if (next !== undefined) {
			if (scope === "global") {
				this.global = next;
			} else {
				this.project = next;
			}
		}
	}
}

export class SettingsManager {
	private imagePolicyRevision = 0;
	getImagePolicyRevision(): number { return this.imagePolicyRevision; }
	private storage: SettingsStorage;
	private globalSettings: Settings;
	// One small identity key per settings owner; no per-render encoding or retained catalog.
	private autoCompactionProvider: string | undefined;
	private autoCompactionModel: string | undefined;
	private autoCompactionKey = "";
	private projectSettings: Settings;
	private effectiveSettings!: Settings;
	private get settings(): Settings { return this.effectiveSettings; }
	private set settings(value: Settings) {
		// Includes overrides, reload and trust changes, not only the interactive toggle.
		if ((this.effectiveSettings?.images?.blockImages ?? false) !== (value.images?.blockImages ?? false)) this.imagePolicyRevision++;
		this.effectiveSettings = value;
	}
	private projectTrusted: boolean;
	private modifiedFields = new Set<keyof Settings>(); // Track global fields modified during session
	private modifiedNestedFields = new Map<keyof Settings, Set<string>>(); // Track global nested field modifications
	private modifiedProjectFields = new Set<keyof Settings>(); // Track project fields modified during session
	private modifiedProjectNestedFields = new Map<keyof Settings, Set<string>>(); // Track project nested field modifications
	private globalSettingsLoadError: Error | null = null; // Track if global settings file had parse errors
	private projectSettingsLoadError: Error | null = null; // Track if project settings file had parse errors
	private writeQueue: Promise<void> = Promise.resolve();
	private errors: SettingsError[];
	private settingsPaths: SettingsPaths;

	private constructor(
		storage: SettingsStorage,
		initialGlobal: Settings,
		initialProject: Settings,
		globalLoadError: Error | null = null,
		projectLoadError: Error | null = null,
		initialErrors: SettingsError[] = [],
		projectTrusted = true,
		settingsPaths: SettingsPaths = {},
	) {
		this.storage = storage;
		this.globalSettings = initialGlobal;
		this.projectSettings = initialProject;
		this.projectTrusted = projectTrusted;
		this.globalSettingsLoadError = globalLoadError;
		this.projectSettingsLoadError = projectLoadError;
		this.errors = [...initialErrors];
		this.settingsPaths = settingsPaths;
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
		if (initialGlobal.executionEnvironment === undefined
			&& (initialGlobal.permissionMode === "read-only" || initialGlobal.permissionMode === "sandbox-write")) {
			this.setPermissionModeForSession(initialGlobal.permissionMode);
		}
	}

	/** Create a SettingsManager that loads from files */
	static create(
		cwd: string,
		agentDir: string = getAgentDir(),
		options: SettingsManagerCreateOptions = {},
	): SettingsManager {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		const storage = new FileSettingsStorage(resolvedCwd, resolvedAgentDir);
		return SettingsManager.fromStorageWithPaths(storage, options, {
			global: join(getConfigDir(resolvedAgentDir), "settings.json"),
			project: join(resolvedCwd, CONFIG_DIR_NAME, "config", "settings.json"),
		});
	}

	/** Create a SettingsManager from an arbitrary storage backend */
	static fromStorage(storage: SettingsStorage, options: SettingsManagerCreateOptions = {}): SettingsManager {
		return SettingsManager.fromStorageWithPaths(storage, options);
	}

	/** Create a manager while retaining optional file paths for reported storage errors. */
	private static fromStorageWithPaths(
		storage: SettingsStorage,
		options: SettingsManagerCreateOptions,
		settingsPaths: SettingsPaths = {},
	): SettingsManager {
		const projectTrusted = options.projectTrusted ?? true;
		storage.assertProjectIdentity?.();
		const globalLoad = SettingsManager.tryLoadFromStorage(storage, "global");
		// First Windows installation only. Re-check under the storage lock so a
		// concurrent settings writer cannot be overwritten. Existing configurations
		// keep their compatibility path until an explicit profile is selected.
		if (process.platform === "win32" && settingsPaths.global && !globalLoad.error && !existsSync(settingsPaths.global)) {
			storage.withLock("global", current => {
				if (current !== undefined && current !== "") return undefined;
				globalLoad.settings.permissionMode = "sandbox-write";
				return JSON.stringify(globalLoad.settings, null, 2);
			});
		}
		const projectLoad = SettingsManager.tryLoadFromStorage(storage, "project", projectTrusted);
		const initialErrors: SettingsError[] = [];
		if (globalLoad.error) {
			initialErrors.push(toSettingsError("global", globalLoad.error, settingsPaths.global));
		}
		if (projectLoad.error) {
			initialErrors.push(toSettingsError("project", projectLoad.error, settingsPaths.project));
		}

		return new SettingsManager(
			storage,
			globalLoad.settings,
			projectLoad.settings,
			globalLoad.error,
			projectLoad.error,
			initialErrors,
			projectTrusted,
			settingsPaths,
		);
	}

	/** Create an in-memory SettingsManager (no file I/O) */
	static inMemory(settings: Partial<Settings> = {}, options: SettingsManagerCreateOptions = {}): SettingsManager {
		const storage = new InMemorySettingsStorage();
		const initialSettings = SettingsManager.migrateSettings(structuredClone(settings) as Record<string, unknown>);
		storage.withLock("global", () => JSON.stringify(initialSettings, null, 2));
		return SettingsManager.fromStorage(storage, options);
	}

	private static loadFromStorage(storage: SettingsStorage, scope: SettingsScope, projectTrusted = true): Settings {
		if (scope === "project" && !projectTrusted) {
			return {};
		}

		let content: string | undefined;
		storage.withLock(scope, (current) => {
			content = current;
			return undefined;
		});

		if (!content) {
			return {};
		}
		const settings = JSON.parse(stripBom(content));
		return SettingsManager.migrateSettings(settings);
	}

	private static tryLoadFromStorage(
		storage: SettingsStorage,
		scope: SettingsScope,
		projectTrusted = true,
	): { settings: Settings; error: Error | null } {
		try {
			return { settings: SettingsManager.loadFromStorage(storage, scope, projectTrusted), error: null };
		} catch (error) {
			return { settings: {}, error: error as Error };
		}
	}

	/** Migrate old settings format to new format */
	private static migrateSettings(settings: Record<string, unknown>): Settings {
		// Migrate queueMode -> steeringMode
		if ("queueMode" in settings && !("steeringMode" in settings)) {
			settings.steeringMode = settings.queueMode;
			settings.queueMode = undefined;
		}

		// Migrate legacy websockets boolean -> transport enum
		if (!("transport" in settings) && typeof settings.websockets === "boolean") {
			settings.transport = settings.websockets ? "websocket" : "sse";
			settings.websockets = undefined;
		}

		// Migrate old skills object format to new array format
		if (
			"skills" in settings &&
			typeof settings.skills === "object" &&
			settings.skills !== null &&
			!Array.isArray(settings.skills)
		) {
			const skillsSettings = settings.skills as {
				enableSkillCommands?: boolean;
				customDirectories?: unknown;
			};
			if (skillsSettings.enableSkillCommands !== undefined && settings.enableSkillCommands === undefined) {
				settings.enableSkillCommands = skillsSettings.enableSkillCommands;
			}
			if (Array.isArray(skillsSettings.customDirectories) && skillsSettings.customDirectories.length > 0) {
				settings.skills = skillsSettings.customDirectories;
			} else {
				settings.skills = undefined;
			}
		}

		// Migrate retry.maxDelayMs -> retry.provider.maxRetryDelayMs
		if (
			"retry" in settings &&
			typeof settings.retry === "object" &&
			settings.retry !== null &&
			!Array.isArray(settings.retry)
		) {
			const retrySettings = settings.retry as Record<string, unknown>;
			const providerSettings =
				typeof retrySettings.provider === "object" && retrySettings.provider !== null
					? (retrySettings.provider as Record<string, unknown>)
					: undefined;
			if (
				typeof retrySettings.maxDelayMs === "number" &&
				(providerSettings?.maxRetryDelayMs === undefined || providerSettings?.maxRetryDelayMs === null)
			) {
				retrySettings.provider = {
					...(providerSettings ?? {}),
					maxRetryDelayMs: retrySettings.maxDelayMs,
				};
			}
			retrySettings.maxDelayMs = undefined;
		}

		return settings as Settings;
	}

	getGlobalSettings(): Settings {
		return structuredClone(this.globalSettings);
	}

	private executionEnvironmentOverride?: "sandbox" | "trusted-host";
	private permissionModeOverride?: import("./permission-mode.ts").SessionPermissionMode;
	private sessionDirectories: readonly string[] = [];
	getSessionDirectories(): readonly string[] { return this.sessionDirectories; }
	setSessionDirectories(directories: readonly string[]): void { this.sessionDirectories = Object.freeze([...directories]); }
	getPermissionMode(): import("./permission-mode.ts").SessionPermissionMode | undefined { return this.permissionModeOverride; }
	setPermissionModeForSession(mode: import("./permission-mode.ts").SessionPermissionMode): void {
		assertPermissionMode(mode);
		this.permissionModeOverride = mode;
		this.executionEnvironmentOverride = isHostPermissionMode(mode) ? "trusted-host" : "sandbox";
	}
	getExecutionEnvironment(): "sandbox" | "trusted-host" | undefined {
		return this.executionEnvironmentFor(this.globalSettings);
	}

	private executionEnvironmentFor(settings: Settings): "sandbox" | "trusted-host" | undefined {
		const value = this.executionEnvironmentOverride ?? settings.executionEnvironment;
		if (value !== undefined && value !== "sandbox" && value !== "trusted-host") throw new Error("Invalid global executionEnvironment; expected sandbox or trusted-host");
		return value;
	}
	/** Startup-only explicit CLI selection. Never persisted or merged from project settings. */
	setExecutionEnvironmentForSession(value: "sandbox" | "trusted-host"): void {
		if (value !== "sandbox" && value !== "trusted-host") throw new Error("Invalid execution environment");
		this.executionEnvironmentOverride = value;
	}

	getProjectSettings(): Settings {
		return structuredClone(this.projectSettings);
	}

	isProjectTrusted(revalidateIdentity = false): boolean {
		if (this.projectTrusted && revalidateIdentity) {
			// A non-file owner without identity evidence cannot trust newly read disk resources.
			if (!this.storage.assertProjectIdentity) return false;
			this.storage.assertProjectIdentity();
		}
		return this.projectTrusted;
	}

	setProjectTrusted(trusted: boolean): void {
		if (trusted) this.storage.assertProjectIdentity?.();
		if (this.projectTrusted === trusted) {
			return;
		}

		this.projectTrusted = trusted;
		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();

		if (!trusted) {
			this.projectSettings = {};
			this.projectSettingsLoadError = null;
			this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
			return;
		}

		const projectLoad = SettingsManager.tryLoadFromStorage(this.storage, "project", trusted);
		this.projectSettings = projectLoad.settings;
		this.projectSettingsLoadError = projectLoad.error;
		if (projectLoad.error) {
			this.recordError("project", projectLoad.error);
		}
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	assertProjectIdentity(): void {
		// Identity failure must stop the reload before loading trusted packages.
		if (this.projectTrusted) this.storage.assertProjectIdentity?.();
	}

	async reload(options?: { expectedSandbox: boolean }): Promise<void> {
		await this.writeQueue;
		this.assertProjectIdentity();
		const globalLoad = SettingsManager.tryLoadFromStorage(this.storage, "global");
		if (options) {
			// Validate the same candidate we will install, including session overrides.
			const candidate = globalLoad.error ? this.globalSettings : globalLoad.settings;
			if ((this.executionEnvironmentFor(candidate) === "sandbox") !== options.expectedSandbox)
				throw new Error("Execution environment changes require a new session runtime");
		}
		if (!globalLoad.error) {
			this.globalSettings = globalLoad.settings;
			this.globalSettingsLoadError = null;
		} else {
			this.globalSettingsLoadError = globalLoad.error;
			this.recordError("global", globalLoad.error);
		}

		this.modifiedFields.clear();
		this.modifiedNestedFields.clear();
		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();

		const projectLoad = SettingsManager.tryLoadFromStorage(this.storage, "project", this.projectTrusted);
		if (!projectLoad.error) {
			this.projectSettings = projectLoad.settings;
			this.projectSettingsLoadError = null;
		} else {
			this.projectSettingsLoadError = projectLoad.error;
			this.recordError("project", projectLoad.error);
		}

		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	/** Apply additional overrides on top of current settings */
	applyOverrides(overrides: Partial<Settings>): void {
		this.settings = deepMergeSettings(this.settings, overrides);
	}

	/** Mark a global field as modified during this session */
	private markModified(field: keyof Settings, nestedKey?: string): void {
		this.modifiedFields.add(field);
		if (nestedKey) {
			if (!this.modifiedNestedFields.has(field)) {
				this.modifiedNestedFields.set(field, new Set());
			}
			this.modifiedNestedFields.get(field)!.add(nestedKey);
		}
	}

	/** Mark a project field as modified during this session */
	private markProjectModified(field: keyof Settings, nestedKey?: string): void {
		this.modifiedProjectFields.add(field);
		if (nestedKey) {
			if (!this.modifiedProjectNestedFields.has(field)) {
				this.modifiedProjectNestedFields.set(field, new Set());
			}
			this.modifiedProjectNestedFields.get(field)!.add(nestedKey);
		}
	}

	private assertProjectTrustedForWrite(): void {
		if (!this.projectTrusted) {
			throw new Error("Project is not trusted; refusing to write project settings");
		}
	}

	private recordError(scope: SettingsScope, error: unknown): SettingsError {
		const settingsError = toSettingsError(scope, error, this.settingsPaths[scope]);
		this.errors.push(settingsError);
		return settingsError;
	}

	private clearModifiedScope(scope: SettingsScope): void {
		if (scope === "global") {
			this.modifiedFields.clear();
			this.modifiedNestedFields.clear();
			return;
		}

		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();
	}

	private enqueueWrite(scope: SettingsScope, task: () => void, clearModifiedFields = true): Promise<SettingsError | undefined> {
		const completion = this.writeQueue.then(() => {
			try {
				if (scope === "project") {
					this.assertProjectTrustedForWrite();
				}
				task();
				if (clearModifiedFields) this.clearModifiedScope(scope);
				return undefined;
			} catch (error) {
				return this.recordError(scope, error);
			}
		});
		this.writeQueue = completion.then(() => undefined);
		return completion;
	}

	private cloneModifiedNestedFields(source: Map<keyof Settings, Set<string>>): Map<keyof Settings, Set<string>> {
		const snapshot = new Map<keyof Settings, Set<string>>();
		for (const [key, value] of source.entries()) {
			snapshot.set(key, new Set(value));
		}
		return snapshot;
	}

	private persistScopedSettings(
		scope: SettingsScope,
		snapshotSettings: Settings,
		modifiedFields: Set<keyof Settings>,
		modifiedNestedFields: Map<keyof Settings, Set<string>>,
	): void {
		this.storage.withLock(scope, (current) => {
			const currentFileSettings = current
				? SettingsManager.migrateSettings(JSON.parse(stripBom(current)) as Record<string, unknown>)
				: {};
			const mergedSettings: Settings = { ...currentFileSettings };
			for (const field of modifiedFields) {
				const value = snapshotSettings[field];
				if (modifiedNestedFields.has(field)) {
					const nestedModified = modifiedNestedFields.get(field)!;
					const currentNested = currentFileSettings[field];
					const baseNested: Record<string, unknown> = isMergeableObject(currentNested) ? currentNested : {};
					const inMemoryNested =
						typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
					const mergedNested: Record<string, unknown> = {};
					let hasNestedValue = false;
					const baseNestedKeys = Object.keys(baseNested);
					for (let index = 0; index < baseNestedKeys.length; index++) {
						const nestedKey = baseNestedKeys[index]!;
						if (nestedModified.has(nestedKey)) continue;
						setOwnProperty(mergedNested, nestedKey, baseNested[nestedKey]);
						hasNestedValue = true;
					}
					for (const nestedKey of nestedModified) {
						if (inMemoryNested && Object.hasOwn(inMemoryNested, nestedKey)) {
							setOwnProperty(mergedNested, nestedKey, inMemoryNested[nestedKey]);
							hasNestedValue = true;
						}
					}
					if (hasNestedValue) (mergedSettings as Record<string, unknown>)[field] = mergedNested;
					else (mergedSettings as Record<string, unknown>)[field] = undefined;
				} else {
					(mergedSettings as Record<string, unknown>)[field] = value;
				}
			}

			return JSON.stringify(mergedSettings, null, 2);
		});
	}

	private save(): Promise<SettingsError | undefined> {
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);

		if (this.globalSettingsLoadError) {
			return Promise.resolve(toSettingsError("global", this.globalSettingsLoadError, this.settingsPaths.global));
		}

		const snapshotGlobalSettings = structuredClone(this.globalSettings);
		const modifiedFields = new Set(this.modifiedFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedNestedFields);

		return this.enqueueWrite("global", () => {
			this.persistScopedSettings("global", snapshotGlobalSettings, modifiedFields, modifiedNestedFields);
		});
	}

	private saveProjectSettings(settings: Settings): void {
		this.assertProjectTrustedForWrite();
		this.projectSettings = structuredClone(settings);
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);

		if (this.projectSettingsLoadError) {
			return;
		}

		const snapshotProjectSettings = structuredClone(this.projectSettings);
		const modifiedFields = new Set(this.modifiedProjectFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedProjectNestedFields);
		this.enqueueWrite("project", () => {
			this.persistScopedSettings("project", snapshotProjectSettings, modifiedFields, modifiedNestedFields);
		});
	}

	private updateProjectSettings(field: keyof Settings, update: (settings: Settings) => void): void {
		this.assertProjectTrustedForWrite();
		const projectSettings = structuredClone(this.projectSettings);
		update(projectSettings);
		this.markProjectModified(field);
		this.saveProjectSettings(projectSettings);
	}

	async flush(): Promise<void> {
		await this.writeQueue;
	}

	drainErrors(): SettingsError[] {
		const drained = [...this.errors];
		this.errors = [];
		return drained;
	}

	getLastChangelogVersion(): string | undefined {
		return this.settings.lastChangelogVersion;
	}

	setLastChangelogVersion(version: string): void {
		this.globalSettings.lastChangelogVersion = version;
		this.markModified("lastChangelogVersion");
		this.save();
	}

	getLastUpdateNotificationVersion(): string | undefined {
		return this.settings.lastUpdateNotificationVersion;
	}

	setLastUpdateNotificationVersion(version: string): void {
		this.globalSettings.lastUpdateNotificationVersion = version;
		this.settings.lastUpdateNotificationVersion = version;
		this.markModified("lastUpdateNotificationVersion");
		this.save();
	}

	getSessionDir(): string | undefined {
		const sessionDir = this.settings.sessionDir;
		return sessionDir ? normalizePath(sessionDir) : sessionDir;
	}

	getDefaultProvider(): string | undefined {
		return this.settings.defaultProvider;
	}

	getDefaultModel(): string | undefined {
		return this.settings.defaultModel;
	}

	setDefaultProvider(provider: string): void {
		this.globalSettings.defaultProvider = provider;
		this.markModified("defaultProvider");
		this.save();
	}

	setDefaultModel(modelId: string): void {
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultModel");
		this.save();
	}

	setDefaultModelAndProvider(provider: string, modelId: string): void {
		this.globalSettings.defaultProvider = provider;
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultProvider");
		this.markModified("defaultModel");
		this.save();
	}

	getSteeringMode(): "all" | "one-at-a-time" {
		return this.settings.steeringMode || "one-at-a-time";
	}

	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.globalSettings.steeringMode = mode;
		this.markModified("steeringMode");
		this.save();
	}

	getFollowUpMode(): "all" | "one-at-a-time" {
		return this.settings.followUpMode || "one-at-a-time";
	}

	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.globalSettings.followUpMode = mode;
		this.markModified("followUpMode");
		this.save();
	}

	getThemeSetting(): string | undefined {
		const value = this.settings.theme;
		if (typeof value === "string") return value;
		return undefined;
	}

	getTheme(): string | undefined {
		const theme = this.getThemeSetting();
		return theme?.includes("/") ? undefined : theme;
	}

	setTheme(theme: string): void {
		this.globalSettings.theme = theme;
		this.markModified("theme");
		this.save();
	}

	getDefaultThinkingLevel(): ThinkingLevel | undefined {
		return this.settings.defaultThinkingLevel;
	}

	setDefaultThinkingLevel(level: ThinkingLevel): void {
		this.globalSettings.defaultThinkingLevel = level;
		this.markModified("defaultThinkingLevel");
		this.save();
	}

	getModelThinkingLevel(provider: string, modelId: string): ThinkingLevel | undefined {
		return this.settings.modelThinkingLevels?.[`${provider}/${modelId}`];
	}

	getAllModelThinkingLevels(): Record<string, ThinkingLevel> {
		return { ...(this.settings.modelThinkingLevels ?? {}) };
	}

	setModelThinkingLevel(provider: string, modelId: string, level: ThinkingLevel): void {
		const key = `${provider}/${modelId}`;
		this.globalSettings.modelThinkingLevels ??= {};
		this.globalSettings.modelThinkingLevels[key] = level;
		this.markModified("modelThinkingLevels", key);
		this.save();
	}

	removeModelThinkingLevel(provider: string, modelId: string): void {
		const current = this.globalSettings.modelThinkingLevels;
		if (!current) return;
		const key = `${provider}/${modelId}`;
		const remaining: Record<string, ThinkingLevel> = {};
		let hasOverrides = false;
		const currentKeys = Object.keys(current);
		for (let index = 0; index < currentKeys.length; index++) {
			const currentKey = currentKeys[index]!;
			if (currentKey === key) continue;
			remaining[currentKey] = current[currentKey]!;
			hasOverrides = true;
		}
		this.globalSettings.modelThinkingLevels = hasOverrides ? remaining : undefined;
		this.markModified("modelThinkingLevels", key);
		this.save();
	}

	getTransport(): TransportSetting {
		return this.settings.transport ?? "auto";
	}

	setTransport(transport: TransportSetting): void {
		this.globalSettings.transport = transport;
		this.markModified("transport");
		this.save();
	}

	getCompactionEnabled(): boolean {
		return this.settings.compaction?.enabled ?? true;
	}

	setCompactionEnabled(enabled: boolean): void {
		if (!this.globalSettings.compaction) {
			this.globalSettings.compaction = {};
		}
		this.globalSettings.compaction.enabled = enabled;
		this.markModified("compaction", "enabled");
		this.save();
	}

	getCompactionReserveTokens(): number {
		return this.settings.compaction?.reserveTokens ?? 16384;
	}

	getCompactionKeepRecentTokens(): number {
		return this.settings.compaction?.keepRecentTokens ?? DEFAULT_COMPACTION_KEEP_RECENT_TOKENS;
	}

	private getAutoCompactionKey(provider: string, modelId: string): string {
		if (this.autoCompactionProvider !== provider || this.autoCompactionModel !== modelId) {
			this.autoCompactionKey = autoCompactionSettingKey(provider, modelId);
			this.autoCompactionProvider = provider;
			this.autoCompactionModel = modelId;
		}
		return this.autoCompactionKey;
	}

	getAutoCompactionPercentage(provider: string, modelId: string): number {
		const value = this.globalSettings.modelAutoCompactionPercentages?.[this.getAutoCompactionKey(provider, modelId)];
		return isAutoCompactionPercentage(value) ? value : DEFAULT_AUTO_COMPACTION_PERCENTAGE;
	}

	setAutoCompactionPercentage(provider: string, modelId: string, percentage: number): Promise<SettingsError | undefined> {
		if (!isAutoCompactionPercentage(percentage)) throw new Error("Auto-compaction percentage must be between 1 and 100.");
		if (this.globalSettingsLoadError) return Promise.resolve(toSettingsError("global", this.globalSettingsLoadError, this.settingsPaths.global));
		const key = this.getAutoCompactionKey(provider, modelId);
		// This explicit edit owns a one-key transaction, not a generic dirty snapshot.
		// Publish only after persistence; FIFO order preserves newer edits after failure.
		const snapshot: Settings = { modelAutoCompactionPercentages: { [key]: percentage } };
		const fields = new Set<keyof Settings>(["modelAutoCompactionPercentages"]);
		const nested = new Map<keyof Settings, Set<string>>([["modelAutoCompactionPercentages", new Set([key])]]);
		return this.enqueueWrite("global", () => {
			this.persistScopedSettings("global", snapshot, fields, nested);
			this.globalSettings.modelAutoCompactionPercentages ??= {};
			setOwnProperty(this.globalSettings.modelAutoCompactionPercentages, key, percentage);
			this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
		}, false); // A successful one-key write must not clear unrelated dirty fields.
	}

	getCompactionSettings(model?: { provider: string; id: string }): { enabled: boolean; reserveTokens: number; keepRecentTokens: number; autoCompactPercentage: number } {
		return {
			autoCompactPercentage: model ? this.getAutoCompactionPercentage(model.provider, model.id) : DEFAULT_AUTO_COMPACTION_PERCENTAGE,
			enabled: this.getCompactionEnabled(),
			reserveTokens: this.getCompactionReserveTokens(),
			keepRecentTokens: this.getCompactionKeepRecentTokens(),
		};
	}

	getBranchSummarySettings(): { reserveTokens: number; maxTokens?: number; skipPrompt: boolean } {
		return {
			reserveTokens: this.settings.branchSummary?.reserveTokens ?? 16384,
			maxTokens: this.settings.branchSummary?.maxTokens,
			skipPrompt: this.settings.branchSummary?.skipPrompt ?? false,
		};
	}

	getBranchSummarySkipPrompt(): boolean {
		return this.settings.branchSummary?.skipPrompt ?? false;
	}

	getRetryEnabled(): boolean {
		return this.settings.retry?.enabled ?? true;
	}

	setRetryEnabled(enabled: boolean): void {
		if (!this.globalSettings.retry) {
			this.globalSettings.retry = {};
		}
		this.globalSettings.retry.enabled = enabled;
		this.markModified("retry", "enabled");
		this.save();
	}

	getRetrySettings(): { enabled: boolean; maxRetries: number; baseDelayMs: number } {
		return {
			enabled: this.getRetryEnabled(),
			// Six retries wait 90s in total at the default base delay, excluding request time.
			maxRetries: this.settings.retry?.maxRetries ?? 6,
			baseDelayMs: this.settings.retry?.baseDelayMs ?? 2000,
		};
	}

	getHttpIdleTimeoutMs(): number {
		return parseTimeoutSetting(this.settings.httpIdleTimeoutMs, "httpIdleTimeoutMs") ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
	}

	setHttpIdleTimeoutMs(timeoutMs: number): void {
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			throw new Error(`Invalid httpIdleTimeoutMs setting: ${String(timeoutMs)}`);
		}
		this.globalSettings.httpIdleTimeoutMs = Math.floor(timeoutMs);
		this.markModified("httpIdleTimeoutMs");
		this.save();
	}

	getProviderRetrySettings(): { timeoutMs?: number; maxRetries?: number; maxRetryDelayMs: number } {
		return {
			timeoutMs: this.settings.retry?.provider?.timeoutMs,
			maxRetries: this.settings.retry?.provider?.maxRetries,
			maxRetryDelayMs: this.settings.retry?.provider?.maxRetryDelayMs ?? 60000,
		};
	}

	getWebSocketConnectTimeoutMs(): number | undefined {
		return parseTimeoutSetting(this.settings.websocketConnectTimeoutMs, "websocketConnectTimeoutMs");
	}

	getHideThinkingBlock(): boolean {
		return this.settings.hideThinkingBlock ?? false;
	}

	getShowCacheMissNotices(): boolean {
		return this.settings.showCacheMissNotices ?? false;
	}

	getExternalEditorCommand(): string {
		const configuredEditor = this.settings.externalEditor;
		if (typeof configuredEditor === "string" && configuredEditor.trim() !== "") {
			return configuredEditor;
		}
		const environmentEditor = process.env.VISUAL || process.env.EDITOR;
		if (environmentEditor) {
			return environmentEditor;
		}
		return process.platform === "win32" ? "notepad" : "nano";
	}

	setHideThinkingBlock(hide: boolean): void {
		this.globalSettings.hideThinkingBlock = hide;
		this.markModified("hideThinkingBlock");
		this.save();
	}

	setShowCacheMissNotices(show: boolean): void {
		this.globalSettings.showCacheMissNotices = show;
		this.markModified("showCacheMissNotices");
		this.save();
	}

	getShellPath(): string | undefined {
		const shellPath = this.settings.shellPath;
		return shellPath ? normalizePath(shellPath) : shellPath;
	}

	/** Only a trusted host shell may supply a helper that runs during permission evaluation. */
	getGitBashTempShell(): string | false | undefined {
		if (this.getShellCommandPrefix() || this.settings.shellPath !== this.globalSettings.shellPath) return false;
		return this.getShellPath();
	}

	setShellPath(path: string | undefined): void {
		this.globalSettings.shellPath = path;
		this.markModified("shellPath");
		this.save();
	}

	/** PowerShell executable override. Global-only so project configuration cannot redirect executable loading. */
	getPowerShellPath(): string | undefined {
		const powershellPath = this.globalSettings.powershellPath;
		return powershellPath ? normalizePath(powershellPath) : powershellPath;
	}

	getSandboxToolchains(): Settings["sandboxToolchains"] {
		return this.globalSettings.sandboxToolchains;
	}

	getSandboxNetwork(): SandboxNetwork { return parseSandboxNetwork(this.globalSettings.sandboxNetwork); }
	setSandboxNetwork(value: SandboxNetwork): void {
		this.globalSettings.sandboxNetwork = parseSandboxNetwork(value);
		this.markModified("sandboxNetwork"); this.save();
	}

	setPowerShellPath(path: string | undefined): void {
		this.globalSettings.powershellPath = path;
		this.markModified("powershellPath");
		this.save();
	}

	/** Persisted PowerShell availability. Global-only so projects cannot enable or redirect an executable. */
	getPowerShellStatus(): PowerShellStatusSettings | undefined {
		const status = this.globalSettings.powershellStatus;
		if (!status) return undefined;
		return {
			...status,
			path: status.path ? normalizePath(status.path) : undefined,
			configuredPath: status.configuredPath ? normalizePath(status.configuredPath) : undefined,
		};
	}

	setPowerShellStatus(status: PowerShellStatusSettings): void {
		this.globalSettings.powershellStatus = { ...status };
		this.markModified("powershellStatus");
		this.save();
	}

	async setPowerShellStatusDurably(status: PowerShellStatusSettings): Promise<void> {
		this.globalSettings.powershellStatus = { ...status };
		this.markModified("powershellStatus");
		const writeError = await this.save();
		if (writeError) throw writeError.error;
	}

	getQuietStartup(): boolean {
		return this.settings.quietStartup ?? false;
	}

	setQuietStartup(quiet: boolean): void {
		this.globalSettings.quietStartup = quiet;
		this.markModified("quietStartup");
		this.save();
	}

	getDefaultProjectTrust(): DefaultProjectTrust {
		const value = this.globalSettings.defaultProjectTrust;
		return value === "always" || value === "never" ? value : "ask";
	}

	setDefaultProjectTrust(defaultProjectTrust: DefaultProjectTrust): void {
		this.globalSettings.defaultProjectTrust = defaultProjectTrust;
		this.markModified("defaultProjectTrust");
		this.save();
	}

	getShellCommandPrefix(): string | undefined {
		return this.settings.shellCommandPrefix;
	}

	setShellCommandPrefix(prefix: string | undefined): void {
		this.globalSettings.shellCommandPrefix = prefix;
		this.markModified("shellCommandPrefix");
		this.save();
	}

	getNpmCommand(): string[] | undefined {
		return this.settings.npmCommand ? [...this.settings.npmCommand] : undefined;
	}

	setNpmCommand(command: string[] | undefined): void {
		this.globalSettings.npmCommand = command ? [...command] : undefined;
		this.markModified("npmCommand");
		this.save();
	}

	getCollapseChangelog(): boolean {
		return this.settings.collapseChangelog ?? false;
	}

	setCollapseChangelog(collapse: boolean): void {
		this.globalSettings.collapseChangelog = collapse;
		this.markModified("collapseChangelog");
		this.save();
	}

	getEnableInstallTelemetry(): boolean {
		return this.settings.enableInstallTelemetry ?? true;
	}

	setEnableInstallTelemetry(enabled: boolean): void {
		this.globalSettings.enableInstallTelemetry = enabled;
		this.markModified("enableInstallTelemetry");
		this.save();
	}

	getEnableAnalytics(): boolean {
		return this.settings.enableAnalytics ?? false;
	}

	getTrackingId(): string | undefined {
		return this.settings.trackingId;
	}

	/** Set the analytics opt-in preference; generates a tracking identifier on first opt-in */
	setEnableAnalytics(enabled: boolean): void {
		this.globalSettings.enableAnalytics = enabled;
		this.markModified("enableAnalytics");
		if (enabled && !this.globalSettings.trackingId) {
			this.globalSettings.trackingId = randomUUID();
			this.markModified("trackingId");
		}
		this.save();
	}

	getPackages(): PackageSource[] {
		return [...(this.settings.packages ?? [])];
	}

	setPackages(packages: PackageSource[]): void {
		this.globalSettings.packages = packages;
		this.markModified("packages");
		this.save();
	}

	setProjectPackages(packages: PackageSource[]): void {
		this.updateProjectSettings("packages", (settings) => {
			settings.packages = packages;
		});
	}

	getExtensionPaths(): string[] {
		return [...(this.settings.extensions ?? [])];
	}

	setExtensionPaths(paths: string[]): void {
		this.globalSettings.extensions = paths;
		this.markModified("extensions");
		this.save();
	}

	setProjectExtensionPaths(paths: string[]): void {
		this.updateProjectSettings("extensions", (settings) => {
			settings.extensions = paths;
		});
	}

	getSkillPaths(): string[] {
		return [...(this.settings.skills ?? [])];
	}

	setSkillPaths(paths: string[]): void {
		this.globalSettings.skills = paths;
		this.markModified("skills");
		this.save();
	}

	setProjectSkillPaths(paths: string[]): void {
		this.updateProjectSettings("skills", (settings) => {
			settings.skills = paths;
		});
	}

	getPromptTemplatePaths(): string[] {
		return [...(this.settings.prompts ?? [])];
	}

	setPromptTemplatePaths(paths: string[]): void {
		this.globalSettings.prompts = paths;
		this.markModified("prompts");
		this.save();
	}

	setProjectPromptTemplatePaths(paths: string[]): void {
		this.updateProjectSettings("prompts", (settings) => {
			settings.prompts = paths;
		});
	}

	getThemePaths(): string[] {
		return [...(this.settings.themes ?? [])];
	}

	setThemePaths(paths: string[]): void {
		this.globalSettings.themes = paths;
		this.markModified("themes");
		this.save();
	}

	setProjectThemePaths(paths: string[]): void {
		this.updateProjectSettings("themes", (settings) => {
			settings.themes = paths;
		});
	}

	getEnableSkillCommands(): boolean {
		return this.settings.enableSkillCommands ?? true;
	}

	setEnableSkillCommands(enabled: boolean): void {
		this.globalSettings.enableSkillCommands = enabled;
		this.markModified("enableSkillCommands");
		this.save();
	}

	getThinkingBudgets(): ThinkingBudgetsSettings | undefined {
		return this.settings.thinkingBudgets;
	}

	getShowImages(): boolean {
		return this.settings.terminal?.showImages ?? true;
	}

	setShowImages(show: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showImages = show;
		this.markModified("terminal", "showImages");
		this.save();
	}

	getImageWidthCells(): number {
		const width = this.settings.terminal?.imageWidthCells;
		if (typeof width !== "number" || !Number.isFinite(width)) {
			return 60;
		}
		return Math.max(1, Math.floor(width));
	}

	setImageWidthCells(width: number): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.imageWidthCells = Math.max(1, Math.floor(width));
		this.markModified("terminal", "imageWidthCells");
		this.save();
	}

	getShowTerminalProgress(): boolean {
		return this.settings.terminal?.showTerminalProgress ?? false;
	}

	setShowTerminalProgress(enabled: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showTerminalProgress = enabled;
		this.markModified("terminal", "showTerminalProgress");
		this.save();
	}

	getFullscreenScrollbar(): ScrollViewScrollbar {
		const mode = this.settings.fullscreenScrollbar;
		return mode === "always" || mode === "hidden" ? mode : "auto";
	}

	setFullscreenScrollbar(mode: ScrollViewScrollbar): void {
		this.globalSettings.fullscreenScrollbar = mode;
		this.markModified("fullscreenScrollbar");
		this.save();
	}

	getImageAutoResize(): boolean {
		return this.settings.images?.autoResize ?? true;
	}
	getRequestImageSettings(): RequestImageSettings { return this.settings.images?.requestBudget ?? EMPTY_IMAGE_REQUEST_SETTINGS; }

	setImageAutoResize(enabled: boolean): void {
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.autoResize = enabled;
		this.markModified("images", "autoResize");
		this.save();
	}

	getBlockImages(): boolean {
		return this.settings.images?.blockImages ?? false;
	}

	getEvidenceLedgerEnabled(): boolean { return this.settings.evidenceLedger?.enabled === true; }

	getToolResultPresentationOptions(): { enabled: true; budgetTokens: number } | undefined {
		const configured = this.settings.toolResultPresentation;
		if (configured?.enabled !== true) return undefined;
		const budgetTokens = configured.budgetTokens;
		if (typeof budgetTokens !== "number" || !Number.isSafeInteger(budgetTokens) || budgetTokens <= 0) {
			throw new Error(
				`Invalid toolResultPresentation.budgetTokens setting: ${String(budgetTokens)}`,
			);
		}
		return { enabled: true, budgetTokens };
	}

	setBlockImages(blocked: boolean): void {
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.blockImages = blocked;
		this.markModified("images", "blockImages");
		this.save();
	}

	getEnabledModels(): string[] | undefined {
		return this.settings.enabledModels;
	}

	getDefaultTools(): string[] | undefined {
		const tools = this.settings.defaultTools;
		return tools ? [...tools] : undefined;
	}

	setEnabledModels(patterns: string[] | undefined): void {
		this.globalSettings.enabledModels = patterns;
		this.markModified("enabledModels");
		this.save();
	}

	getDoubleEscapeAction(): "fork" | "tree" | "none" {
		return this.settings.doubleEscapeAction ?? "tree";
	}

	setDoubleEscapeAction(action: "fork" | "tree" | "none"): void {
		this.globalSettings.doubleEscapeAction = action;
		this.markModified("doubleEscapeAction");
		this.save();
	}

	getTreeFilterMode(): "default" | "no-tools" | "user-only" | "labeled-only" | "all" {
		const mode = this.settings.treeFilterMode;
		const valid = ["default", "no-tools", "user-only", "labeled-only", "all"];
		return mode && valid.includes(mode) ? mode : "default";
	}

	setTreeFilterMode(mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all"): void {
		this.globalSettings.treeFilterMode = mode;
		this.markModified("treeFilterMode");
		this.save();
	}

	getShowHardwareCursor(): boolean {
		return this.settings.showHardwareCursor ?? process.env.SP_HARDWARE_CURSOR === "1";
	}

	setShowHardwareCursor(enabled: boolean): void {
		this.globalSettings.showHardwareCursor = enabled;
		this.markModified("showHardwareCursor");
		this.save();
	}

	getEditorPaddingX(): number {
		return this.settings.editorPaddingX ?? 0;
	}

	setEditorPaddingX(padding: number): void {
		this.globalSettings.editorPaddingX = Math.max(0, Math.min(3, Math.floor(padding)));
		this.markModified("editorPaddingX");
		this.save();
	}

	getOutputPad(): 0 | 1 {
		return this.settings.outputPad === 0 ? 0 : 1;
	}

	setOutputPad(padding: 0 | 1): void {
		this.globalSettings.outputPad = padding;
		this.markModified("outputPad");
		this.save();
	}

	getAutocompleteMaxVisible(): number {
		return this.settings.autocompleteMaxVisible ?? 5;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.globalSettings.autocompleteMaxVisible = Math.max(3, Math.min(20, Math.floor(maxVisible)));
		this.markModified("autocompleteMaxVisible");
		this.save();
	}

	getCodeBlockIndent(): string {
		return this.settings.markdown?.codeBlockIndent ?? "  ";
	}

	getShowLinkUrls(): boolean {
		return this.settings.markdown?.showLinkUrls === true;
	}

	setShowLinkUrls(show: boolean): void {
		this.globalSettings.markdown ??= {};
		this.globalSettings.markdown.showLinkUrls = show;
		this.markModified("markdown", "showLinkUrls");
		this.save();
	}

	getMermaidRenderingMode(): MermaidRenderingMode {
		const mode = this.settings.markdown?.mermaid;
		return mode === "off" || mode === "final" ? mode : "streaming";
	}

	setMermaidRenderingMode(mode: MermaidRenderingMode): void {
		this.globalSettings.markdown ??= {};
		this.globalSettings.markdown.mermaid = mode;
		this.markModified("markdown", "mermaid");
		this.save();
	}

	getWarnings(): WarningSettings {
		return { ...(this.settings.warnings ?? {}) };
	}

	setWarnings(warnings: WarningSettings): void {
		this.globalSettings.warnings = { ...warnings };
		this.markModified("warnings");
		this.save();
	}
}
