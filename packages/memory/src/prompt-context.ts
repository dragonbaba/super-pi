import { MEMORY_POLICY_PROMPT, MEMORY_POLICY_PROMPT_COMPACT } from "./constants.js";
import type { MemoryConfig } from "./types.js";
import type { MemoryStore } from "./store/memory-store.js";
import { buildMemoryDigest } from "./memory-digest.js";

/** Session-frozen digest; sources share a fixed budget, with no per-turn reads. */
export function buildSessionMemoryDigest(
  config: Pick<MemoryConfig, "memoryMode" | "failureInjectionEnabled" | "failureInjectionMaxAgeDays" | "failureInjectionMaxEntries">,
  store: MemoryStore,
  projectStore: MemoryStore | null,
  projectName: string,
): string {
  if (config.memoryMode !== "digest") return "";
  const maxFailures = config.failureInjectionMaxEntries;
  const failures: string[] = [];
  if (config.failureInjectionEnabled && maxFailures > 0) {
    const globalFailures = store.getFailureEntries(config.failureInjectionMaxAgeDays, null);
    const projectFailures = projectStore?.getFailureEntries(config.failureInjectionMaxAgeDays) ?? [];
    for (let index = 0; failures.length < maxFailures && (index < globalFailures.length || index < projectFailures.length); index++) {
      const local = projectFailures[projectFailures.length - 1 - index];
      const global = globalFailures[globalFailures.length - 1 - index];
      if (local !== undefined) failures.push(local);
      if (global !== undefined && failures.length < maxFailures) failures.push(global);
    }
  }
  return buildMemoryDigest({
    user: store.getUserEntries(),
    global: store.getMemoryEntries(),
    project: projectStore ? projectStore.getMemoryEntries() : [],
    projectName,
    failures,
  });
}

type MemoryPolicyConfig = Pick<MemoryConfig, "memoryPolicyStyle" | "memoryPolicyCustomText">;

export function resolveMemoryPolicyPrompt(config: MemoryPolicyConfig): string {
  const style = config.memoryPolicyStyle ?? "full";

  switch (style) {
    case "compact":
      return MEMORY_POLICY_PROMPT_COMPACT;
    case "custom":
      return config.memoryPolicyCustomText && config.memoryPolicyCustomText.trim().length > 0
        ? config.memoryPolicyCustomText
        : MEMORY_POLICY_PROMPT_COMPACT;
    case "none":
      return "";
    case "full":
    default:
      return MEMORY_POLICY_PROMPT;
  }
}

export function buildPromptContext(
  config: Pick<MemoryConfig, "memoryMode" | "memoryPolicyStyle" | "memoryPolicyCustomText">,
  store: MemoryStore,
  projectStore: MemoryStore | null,
  projectName: string,
): string {
  if (config.memoryMode === "off") return "";
  // Digest mode keeps the system prompt to the constant policy; saved memory is
  // sent once per session context as a message (see memory-digest.ts).
  if (config.memoryMode !== "legacy-inject") {
    return resolveMemoryPolicyPrompt(config);
  }

  const memoryBlock = store.formatForSystemPrompt();
  const projectBlock = projectStore ? projectStore.formatProjectBlock(projectName) : "";

  const parts: string[] = [];
  if (memoryBlock) parts.push(memoryBlock);
  if (projectBlock) parts.push(projectBlock);

  return parts.join("\n\n");
}

/**
 * Session-scoped stable prompt appender.
 *
 * Pi calls before_agent_start for every user turn. Memory policy and legacy
 * snapshots are intentionally frozen for the session, so rebuilding and
 * concatenating the same system prompt on every turn is pure allocation. This
 * class caches the combined string and only rebuilds when Pi's upstream base
 * prompt actually changes (for example after an active-tool change).
 */
export class StablePromptAppender {
  private context = "";
  private base: string | undefined;
  private combined: string | undefined;

  setContext(context: string): void {
    if (context === this.context) return;
    this.context = context;
    this.base = undefined;
    this.combined = undefined;
  }

  append(base: string): string | undefined {
    if (!this.context) return undefined;
    if (base !== this.base || this.combined === undefined) {
      this.base = base;
      this.combined = `${base}\n\n${this.context}`;
    }
    return this.combined;
  }
}
