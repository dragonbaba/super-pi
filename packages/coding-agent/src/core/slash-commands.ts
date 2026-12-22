import { APP_NAME } from "../config.ts";
import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export interface BuiltinSlashCommand {
	name: string;
	description: string;
	argumentHint?: string;
	submitOnEnter?: boolean;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{ name: "permissions", description: "选择权限模式；rules 查看本项目规则，refusals 查看和撤销历史拒绝，auto 允许重试被 Auto 拒绝的操作", argumentHint: "rules | refusals | auto" },
	{ name: "add-dir", description: "向当前会话添加工作目录，沿用当前权限模式", argumentHint: "<directory>" },
	{ name: "remove-dir", description: "移除当前会话的附加工作目录", argumentHint: "<directory>" },
	{ name: "dirs", description: "查看当前会话的工作目录" },
	{ name: "settings", description: "Open settings menu" },
	{ name: "autocompact", description: "View or save this provider/model's automatic compaction percentage", argumentHint: "status | <percentage, e.g. 85%>" },
	{ name: "tool-budget", description: "View or explicitly change this session's tool-result text budget", argumentHint: "status | off | <positive tokens>" },
	{ name: "model", description: "Select model (opens selector UI)", argumentHint: "<provider/model>" },
	{ name: "thinking", description: "Set thinking level", argumentHint: "<level>" },
	{ name: "scoped-models", description: "Enable/disable models for Ctrl+P cycling" },
	{ name: "swarm", description: "开启协作团队或直接派发任务", argumentHint: "[任务]" },
	{ name: "swarm models", description: "配置 Swarm 成员可用模型池" },
	{ name: "swarm build", description: "多模块顺序开发、审查与直接返修", argumentHint: "<任务>", submitOnEnter: false },
	{ name: "swarm boost", description: "首轮盲测、揭示反例与攻坚", argumentHint: "<难题>", submitOnEnter: false },
	{ name: "swarm explore", description: "多视角独立只读盲测探索", argumentHint: "<问题>", submitOnEnter: false },
	{ name: "swarm verify", description: "独立审查与父端受控代跑验证", argumentHint: "[范围]" },
	{ name: "swarm ui", description: "打开 Swarm 独立管理面板" },
	{ name: "swarm stop", description: "停止并清理 Swarm 团队" },
	{ name: "export", description: "Export session (HTML default, or specify path: .html/.jsonl)" },
	{ name: "import", description: "Import and resume a session from a JSONL file" },
	{ name: "share", description: "Share session as a secret GitHub gist" },
	{ name: "copy", description: "Copy last agent message to clipboard" },
	{ name: "name", description: "Set session display name" },
	{ name: "session", description: "Show session info and stats" },
	{ name: "changelog", description: "Show changelog entries" },
	{ name: "hotkeys", description: "Show all keyboard shortcuts" },
	{ name: "fork", description: "Create a new fork from a previous user message" },
	{ name: "clone", description: "Duplicate the current session at the current position" },
	{ name: "tree", description: "Navigate session tree (switch branches)" },
	{ name: "trust", description: "Save project trust decision for future sessions" },
	{ name: "login", description: "Configure provider authentication", argumentHint: "<provider>" },
	{ name: "logout", description: "Remove provider authentication" },
	{ name: "new", description: "Start a new session" },
	{ name: "compact", description: "Manually compact the session context" },
	{ name: "resume", description: "Resume a different session" },
	{ name: "reload", description: "Reload keybindings, extensions, skills, prompts, themes, and context files" },
	{ name: "quit", description: `Quit ${APP_NAME}` },
];
