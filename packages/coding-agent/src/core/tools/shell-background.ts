import type { AgentToolResult } from "@super-pi/agent-core";
import type { ShellOrigin } from "../swarm/wake.ts";
import type { BashToolDetails } from "./bash.ts";

const BACKGROUND_LAUNCH = Symbol.for("super-pi.shell-background-launch");
const FOREGROUND_LAUNCH = Symbol.for("super-pi.shell-foreground-launch");
const FAMILY_OWNER = Symbol("shell-family-owner");

/** Only the native executor may confirm family cleanup. Managed commands hold
 * their workspace from task dispatch through process cleanup, not just admission. */
export interface ShellFamilyOwner {
	unconfirmed: boolean;
	workspace?: {
		readonly signal: AbortSignal;
		readonly swarm?: { beginShell(authority: AbortSignal): ShellOrigin };
		acquire(signal: AbortSignal): (() => void) | Promise<() => void> | undefined;
		assertCurrent(): void;
		cleanupFailed(): void;
	};
}
export function bindShellFamily(input: unknown): ShellFamilyOwner {
	if (!input || typeof input !== "object") throw Error("Missing shell input");
	const owner = { unconfirmed: false };
	Object.defineProperty(input, FAMILY_OWNER, { value: owner, configurable: true, writable: true });
	return owner;
}
export function takeShellFamily(input: object): ShellFamilyOwner | undefined {
	const args = input as { [FAMILY_OWNER]?: ShellFamilyOwner };
	const owner = args[FAMILY_OWNER];
	if (owner) args[FAMILY_OWNER] = undefined;
	return owner;
}
export const DEFAULT_BACKGROUND_SHELL_TIMEOUT = 1800;
export const MAX_BACKGROUND_SHELL_TIMEOUT = 7200;
export type BackgroundShellExecution = (signal: AbortSignal) => Promise<AgentToolResult<BashToolDetails | undefined>>;
export type BackgroundShellLaunch = (execute: BackgroundShellExecution, signal: AbortSignal | undefined, release: () => void, family?: ShellFamilyOwner) => AgentToolResult<BashToolDetails>;

/** One invocation owns this control; never serialized or updated per output chunk. */
export interface ShellForegroundControl {
	background: boolean;
	completing: boolean;
	stopUpdates: (() => void) | undefined;
}
type ShellResult = AgentToolResult<BashToolDetails | undefined>;
export type ForegroundShellLaunch = (
	execute: (signal: AbortSignal, publish: (value: ShellResult) => void, control: ShellForegroundControl) => Promise<ShellResult>,
	signal: AbortSignal | undefined, publish: ((value: ShellResult) => void) | undefined, release: () => void,
) => Promise<ShellResult>;

export function attachForegroundShellLaunch(input: object, launch: ForegroundShellLaunch): void {
	Object.defineProperty(input, FOREGROUND_LAUNCH, { value: launch, configurable: true });
}

export function consumeForegroundShellLaunch(input: object): ForegroundShellLaunch | undefined {
	const descriptor = Object.getOwnPropertyDescriptor(input, FOREGROUND_LAUNCH);
	if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "function") return undefined;
	Object.defineProperty(input, FOREGROUND_LAUNCH, { value: undefined, configurable: true });
	return descriptor.value;
}

/** A private, one-use handoff installed only by the final shell authorization. */
export function attachBackgroundShellLaunch(input: object, launch: BackgroundShellLaunch): void {
	Object.defineProperty(input, BACKGROUND_LAUNCH, { value: launch, configurable: true });
}

export function consumeBackgroundShellLaunch(input: object): BackgroundShellLaunch {
	const descriptor = Object.getOwnPropertyDescriptor(input, BACKGROUND_LAUNCH);
	if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "function") {
		throw new Error("[SHELL_BACKGROUND_UNAVAILABLE] Background execution requires the session task manager and fresh shell authorization; no command was started.");
	}
	Object.defineProperty(input, BACKGROUND_LAUNCH, { value: undefined, configurable: true });
	return descriptor.value;
}

export function validateBackgroundShellInput(input: { background?: unknown; cwd?: unknown; timeout?: unknown }): void {
	if (input.background === undefined || input.background === false) return;
	if (input.background !== true) throw new Error("background must be a boolean.");
	if (typeof input.cwd !== "string" || input.cwd.length === 0) throw new Error("Background commands require explicit cwd; use cwd: '.' for the current workspace.");
	if (input.timeout !== undefined && (typeof input.timeout !== "number" || !Number.isFinite(input.timeout) || input.timeout <= 0 || input.timeout > MAX_BACKGROUND_SHELL_TIMEOUT)) {
		throw new Error(`Background command timeout must be greater than 0 and at most ${MAX_BACKGROUND_SHELL_TIMEOUT} seconds; default ${DEFAULT_BACKGROUND_SHELL_TIMEOUT}.`);
	}
}
