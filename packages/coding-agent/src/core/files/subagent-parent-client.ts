import type { AgentTool, NestedToolResultMessage } from "@super-pi/agent-core";
import type { ToolDefinition } from "../extensions/types.ts";
import { assertPermissionMode, type SessionPermissionMode } from "../permission-mode.ts";
import { INVESTIGATION_TOOLS } from "./investigation.ts";
import { assertCheckpointJson } from "../tasks/checkpoints.ts";

// This module is also loaded by the lightweight worker. Keep parent executors out of its dependencies.
export const WORKSPACE_MESSAGE_PREFIX = "sp-workspace-v1:";
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
export const WORKSPACE_TOOLS = new Set([...INVESTIGATION_TOOLS, "write", "edit", "copy", "delete", "move", "file_batch", "file_result", "bash", "powershell"]);
const READY_TIMEOUT_MS = 30_000;
export interface Descriptor { name: string; label: string; description: string; parameters: ToolDefinition["parameters"]; }
export interface SubagentExecutionProfile {
    mode: SessionPermissionMode;
    workspace: string;
    directories: readonly string[];
    generation: number;
    cwd: string;
    writable: boolean;
}

export function encode(packet: unknown): string {
    assertCheckpointJson(packet, MAX_MESSAGE_BYTES, true);
    const json = JSON.stringify(packet);
    if (Buffer.byteLength(json) > MAX_MESSAGE_BYTES) throw new Error("Subagent workspace message exceeds 2 MiB");
    return WORKSPACE_MESSAGE_PREFIX + json;
}
export function decode(raw: string): any {
    if (Buffer.byteLength(raw) > MAX_MESSAGE_BYTES + WORKSPACE_MESSAGE_PREFIX.length) throw new Error("Oversized subagent workspace message");
    const packet = JSON.parse(raw.slice(WORKSPACE_MESSAGE_PREFIX.length));
    if (!packet || !Number.isSafeInteger(packet.id) || packet.id < 1) throw new Error("Invalid subagent workspace sequence");
    return packet;
}
export function errorText(error: unknown): string { return (error instanceof Error ? error.message : String(error)).slice(0, 4096); }

/** Child runtime installs these proxies instead of local files, tasks or another isolation owner. */
export class SubagentParentClient {
    profile!: SubagentExecutionProfile;
    private descriptors: Descriptor[] = [];
    private sequence = 0;
    private resolve?: (packet: any) => void;
    private reject?: (error: Error) => void;
    private timer?: ReturnType<typeof setTimeout>;
    private failure?: Error;
    private signal?: AbortSignal;
    private cancelling = false;
    private readonly message = (raw: unknown): void => {
        if (typeof raw !== "string" || !raw.startsWith(WORKSPACE_MESSAGE_PREFIX)) return;
        try {
            const packet = decode(raw);
            if (!this.resolve || packet.id !== this.sequence || typeof packet.ok !== "boolean") throw new Error("Invalid parent workspace reply");
            const resolve = this.resolve, reject = this.reject!; this.clear();
            // Native completion/interrupt receipts remain authoritative even after cancellation.
            if (packet.ok) resolve(packet); else reject(new Error(packet.reason));
        } catch (error) { this.stop(new Error(errorText(error))); }
    };
    private readonly disconnected = (): void => { this.stop(new Error("Parent workspace channel disconnected; local execution is unavailable")); };
    private readonly aborted = (): void => {
        if (!this.resolve || this.cancelling) return;
        this.cancelling = true;
        try {
            if (!process.connected || !process.send) throw new Error("Parent workspace channel is unavailable");
            process.send(encode({ id: this.sequence, kind: "cancel" }), this.sent);
        } catch (error) { this.stop(new Error(errorText(error))); }
        // Keep the pending result until the parent has joined the bounded native cleanup.
    };
    private readonly sent = (error: Error | null): void => { if (error) this.stop(error); };
    private readonly workerScripts: boolean;
    constructor(workerScripts = false) { this.workerScripts = workerScripts; process.on("message", this.message); process.on("disconnect", this.disconnected); }
    async initialize(): Promise<void> {
        const packet = await this.request("ready");
        assertPermissionMode(packet.profile?.mode);
        if (!Array.isArray(packet.tools) || packet.tools.length > WORKSPACE_TOOLS.size + Number(this.workerScripts) || typeof packet.profile.cwd !== "string") throw new Error("Invalid parent execution profile");
        this.profile = packet.profile; this.descriptors = packet.tools;
    }
    definitions(): Record<string, AgentTool & ToolDefinition> {
        const output: Record<string, AgentTool & ToolDefinition> = {};
        for (const descriptor of this.descriptors) {
            const name = descriptor.name;
            if (!WORKSPACE_TOOLS.has(name) && !(this.workerScripts && name === "codemode")) throw new Error("Unexpected delegated tool: " + name);
            output[name] = { ...descriptor, execute: async (_id, args, signal) => {
                const packet = await this.request("tool", { name, input: args }, signal);
                const result = packet.result as NestedToolResultMessage;
                return { content: result.content, details: result.details, isError: result.isError };
            } };
        }
        return output;
    }
    private request(kind: "ready" | "tool", fields?: object, signal?: AbortSignal): Promise<any> {
        if (this.failure) return Promise.reject(this.failure);
        if (this.resolve) return Promise.reject(new Error("A delegated workspace request is already pending"));
        signal?.throwIfAborted();
        const encoded = encode({ id: this.sequence + 1, kind, ...fields });
        this.sequence++;
        return new Promise((resolve, reject) => {
            this.resolve = resolve; this.reject = reject; this.signal = signal;
            signal?.addEventListener("abort", this.aborted, { once: true });
            // Only initialization has a client deadline; tool requests await the parent's decision.
            if (kind === "ready") this.timer = setTimeout(SubagentParentClient.timeout, READY_TIMEOUT_MS, this);
            try {
                if (!process.connected || !process.send) throw new Error("Parent workspace channel is unavailable");
                process.send(encoded, this.sent);
            } catch (error) { this.stop(new Error(errorText(error))); }
        });
    }
    private static timeout(client: SubagentParentClient): void { client.stop(new Error("Parent execution initialization timed out")); }
    private clear(): void {
        if (this.timer) clearTimeout(this.timer); this.timer = undefined;
        this.signal?.removeEventListener("abort", this.aborted); this.signal = undefined;
        this.cancelling = false;
        this.resolve = undefined; this.reject = undefined;
    }
    private stop(error: Error): void { this.failure ??= error; const reject = this.reject; this.clear(); reject?.(this.failure); }
    dispose(): void {
        this.stop(new Error("Parent execution client closed"));
        process.off("message", this.message); process.off("disconnect", this.disconnected); this.descriptors.length = 0;
    }
}
