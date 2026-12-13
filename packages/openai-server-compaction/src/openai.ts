/**
 * OpenAI/Azure/Codex model and payload helpers.
 *
 * Keeps provider-specific detection, request patching, endpoint classification,
 * and model-key logic out of the higher-level extension wiring.
 */
import type { ExtensionConfig, JsonRecord } from "./config.ts";
import { codexStepMode, COMPACTED_AUDIO_REASON, currentCodexStepIndex, ensurePersistentPolicy, setOwnProperty } from "@super-pi/ai";
import type {
  RemoteCompactionServiceTier,
  ResponsesReasoningConfig,
  ResponsesTextConfig,
} from "./remote-compaction.ts";
import { isRecord, toPositiveInteger } from "./config.ts";
import { unknownText } from "./text.ts";

export type ModelLike = {
  api?: unknown;
  provider?: unknown;
  id?: unknown;
  baseUrl?: unknown;
  compat?: unknown;
  contextWindow?: unknown;
  reasoning?: unknown;
  input?: readonly unknown[];
};

type AssistantMessageLike = {
  role?: unknown;
  provider?: unknown;
  model?: unknown;
  responseId?: unknown;
  stopReason?: unknown;
};

export function hostnameFromBaseUrl(baseUrl: unknown): string | undefined {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return undefined;
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function supportsStore(model: unknown): boolean {
  if (!isRecord(model)) return true;
  const compat = model.compat;
  if (!isRecord(compat)) return true;
  return compat.supportsStore !== false;
}

export function isOpenAIResponsesModel(model: unknown): model is ModelLike {
  return (
    isRecord(model) &&
    (
      model.api === "openai-responses" ||
      model.api === "azure-openai-responses" ||
      model.api === "openai-codex-responses"
    )
  );
}

export function isDirectOpenAIResponsesModel(model: ModelLike): boolean {
  if (model.api !== "openai-responses") return false;
  if (model.provider !== "openai") return false;
  const host = hostnameFromBaseUrl(model.baseUrl);
  return host === undefined || host === "api.openai.com";
}

export function isAzureOpenAIResponsesModel(model: ModelLike): boolean {
  if (model.api !== "azure-openai-responses" && model.api !== "openai-responses") return false;
  const provider = typeof model.provider === "string" ? model.provider : "";
  if (provider === "azure-openai" || provider === "azure-openai-responses") return true;
  const host = hostnameFromBaseUrl(model.baseUrl);
  return typeof host === "string" && host.endsWith(".openai.azure.com");
}

export function isOpenAICodexResponsesModel(model: ModelLike): boolean {
  if (model.api !== "openai-codex-responses") return false;
  const provider = typeof model.provider === "string" ? model.provider : "";
  if (provider === "openai-codex") return true;
  const host = hostnameFromBaseUrl(model.baseUrl);
  return host === "chatgpt.com";
}

export function supportsPreviousResponseId(
  model: unknown,
  cfg: Required<ExtensionConfig>,
): model is ModelLike {
  if (!isOpenAIResponsesModel(model)) return false;
  if (isDirectOpenAIResponsesModel(model)) return true;
  return cfg.includeAzure && isAzureOpenAIResponsesModel(model);
}

export function supportsRemoteCompactionModel(model: unknown): model is ModelLike {
  if (!isOpenAIResponsesModel(model)) return false;
  return isDirectOpenAIResponsesModel(model) || isOpenAICodexResponsesModel(model);
}

export function resolveCompactThreshold(
  model: ModelLike,
  cfg: Required<ExtensionConfig>,
): number {
  if (cfg.compactThreshold > 0) return Math.floor(cfg.compactThreshold);
  const contextWindow = toPositiveInteger(model.contextWindow);
  if (contextWindow) return Math.max(1000, Math.floor(contextWindow * cfg.thresholdRatio));
  return 80000;
}

export function looksLikeResponsesPayload(payload: JsonRecord): boolean {
  return "input" in payload || "model" in payload || "messages" in payload;
}

export function modelKey(model: ModelLike): string {
  return `${unknownText(model.provider)}:${unknownText(model.api)}:${unknownText(model.id)}`;
}

export function applyPayloadPatch(params: {
  payload: JsonRecord;
  model: ModelLike;
  cfg: Required<ExtensionConfig>;
  previousResponseId?: string;
}): JsonRecord {
  const nextPayload: JsonRecord = { ...params.payload };

  if (supportsStore(params.model)) {
    nextPayload.store = true;
  }

  if (nextPayload.context_management === undefined) {
    nextPayload.context_management = [
      {
        type: "compaction",
        compact_threshold: resolveCompactThreshold(params.model, params.cfg),
      },
    ];
  }

  if (
    params.cfg.usePreviousResponseId &&
    params.previousResponseId &&
    nextPayload.previous_response_id === undefined
  ) {
    nextPayload.previous_response_id = params.previousResponseId;
  }

  return nextPayload;
}

export function thinkingLevelToResponsesReasoning(
  thinkingLevel: unknown,
): ResponsesReasoningConfig | undefined {
  if (thinkingLevel === "minimal") return { effort: "minimal", summary: "auto" };
  if (thinkingLevel === "low") return { effort: "low", summary: "auto" };
  if (thinkingLevel === "medium") return { effort: "medium", summary: "auto" };
  if (thinkingLevel === "high") return { effort: "high", summary: "auto" };
  if (thinkingLevel === "xhigh") return { effort: "xhigh", summary: "auto" };
  return undefined;
}

function containsAudio(parts: unknown): boolean {
  if (Array.isArray(parts)) for (const part of parts) if (part?.type === "input_audio") return true;
  return false;
}

function matchesAudioUser(saved: unknown, projected: unknown): boolean {
  if (!Array.isArray(saved) || !Array.isArray(projected) || saved.length !== projected.length) return false;
  for (let i = 0; i < saved.length; i++) {
    const part = projected[i];
    const prior = saved[i];
    if (part?.type === "input_audio") {
      if (prior?.type !== "input_text" || typeof prior.text !== "string" || !prior.text.includes(COMPACTED_AUDIO_REASON)) return false;
    } else if (part?.type !== prior?.type || part?.text !== prior?.text) return false;
  }
  return true;
}

// The journal owns the artifact and durable omission notices. Reuse media
// only from this request's projected tail. Never search before the artifact,
// restore from a file path or store base64 in the compaction checkpoint.
function restoreAudioTail(history: unknown[], original: unknown[]): unknown[] {
  let patched: unknown[] | undefined;
  let user = history.length;
  let skipped = 0;
  for (let i = original.length - 1; i >= 0; i--) {
    const item = original[i];
    if (!isRecord(item)) continue;
    if (item.role === "user") {
      skipped++;
      if (!containsAudio(item.content)) continue;
      while (--user >= 0) {
        const saved = history[user];
        if (!isRecord(saved)) continue;
        if (saved.type === "compaction") break;
        if (saved.role !== "user" || --skipped > 0) continue;
        if (matchesAudioUser(saved.content, item.content)) (patched ??= history.slice())[user] = item;
        break;
      }
      continue;
    }
    if ((item.type !== "function_call_output" && item.type !== "custom_tool_call_output") ||
        typeof item.call_id !== "string" || !containsAudio(item.output)) continue;
    const callType = item.type === "custom_tool_call_output" ? "custom_tool_call" : "function_call";
    let result = -1;
    for (let j = history.length - 1; j >= 0; j--) {
      const saved = history[j];
      if (!isRecord(saved)) continue;
      if (saved.type === "compaction") break;
      if (saved.call_id !== item.call_id) continue;
      if (saved.type === "function_call_output" || saved.type === "custom_tool_call_output") {
        result = j;
      } else if (result >= 0 && (saved.type === "function_call" || saved.type === "custom_tool_call")) {
        for (let k = i - 1; k >= 0; k--) {
          const call = original[k];
          if (!isRecord(call) || call.type !== callType || call.call_id !== item.call_id || call.name !== saved.name) continue;
          patched ??= history.slice();
          patched[j] = call;
          patched[result] = item;
          break;
        }
        break;
      }
    }
  }
  return patched ?? history;
}

export function applyRemoteHistoryPayloadPatch(params: {
  payload: JsonRecord;
  explicitHistory: unknown[];
}): JsonRecord {
  const nextPayload: JsonRecord = {};
  const payloadKeys = Object.keys(params.payload);
  for (let index = 0; index < payloadKeys.length; index++) {
    const key = payloadKeys[index]!;
    if (
      key !== "input"
      && key !== "messages"
      && key !== "previous_response_id"
    ) {
      setOwnProperty(nextPayload, key, params.payload[key]);
    }
  }
  // Codex compaction retains user items and the artifact. The current request
  // still owns its leading developer instructions, including after a restart.
  const original = Array.isArray(params.payload.input) ? params.payload.input : [];
  const first = original[0];
  let input: unknown[] | undefined = isRecord(first) && first.role === "developer" && !codexStepMode(first) ? [first] : undefined;
  // The regular builder owns the active setting, even when its history is replaced.
  // A request with no effort items has no transitions to replay.
  let requested: string | undefined;
  for (let i = original.length - 1; i >= 0; i--) {
    requested = effortOfConfigurationUpdate(original[i]);
    if (requested !== undefined) break;
  }
  let previous = isRecord(params.payload.reasoning) ? params.payload.reasoning.effort : undefined;
  let hasPolicy = false;
  for (let i = 0; i < params.explicitHistory.length; i++) {
    let item = params.explicitHistory[i];
    const effort = effortOfConfigurationUpdate(item);
    if ((effort !== undefined && effort !== "disabled") || (isRecord(item) && item.type === "compaction")) hasPolicy = false;
    if (!hasPolicy && codexStepMode(item) === "persistent") {
      const restored = ensurePersistentPolicy(item);
      if (restored !== item) input ??= params.explicitHistory.slice(0, i);
      item = restored;
      hasPolicy = true;
    }
    if (effort !== undefined) {
      if (requested === undefined || previous === effort) {
        input ??= params.explicitHistory.slice(0, i);
        continue;
      }
      previous = effort;
    }
    input?.push(item);
  }
  if (requested !== undefined && previous !== requested) {
    (input ??= params.explicitHistory.slice()).push({ type: "configuration_update", reasoning: { effort: requested } });
  }
  // Each step owns its mode guidance. Rebuild prior steps from the journal and
  // preserve the new one after the replacement history and effort transitions.
  const stepIndex = currentCodexStepIndex(original);
  if (stepIndex >= 0) {
    const step = original[stepIndex];
    input ??= params.explicitHistory.slice();
    input.push(!hasPolicy && codexStepMode(step) === "persistent" ? ensurePersistentPolicy(step) : step);
    for (let i = stepIndex + 1; i < original.length; i++) input.push(original[i]);
  }
  nextPayload.input = restoreAudioTail(input ?? params.explicitHistory, original);
  return nextPayload;
}

function effortOfConfigurationUpdate(item: unknown): string | undefined {
  return isRecord(item) && item.type === "configuration_update" && isRecord(item.reasoning) &&
    typeof item.reasoning.effort === "string" ? item.reasoning.effort : undefined;
}

export function extractResponsesReasoningConfig(payload: unknown): ResponsesReasoningConfig | undefined {
  if (!isRecord(payload) || !isRecord(payload.reasoning)) return undefined;
  const effort = payload.reasoning.effort;
  const summary = payload.reasoning.summary;
  const normalized: ResponsesReasoningConfig = {
    ...(typeof effort === "string" ? { effort: effort as ResponsesReasoningConfig["effort"] } : {}),
    ...(
      summary === null || typeof summary === "string"
        ? { summary: summary as ResponsesReasoningConfig["summary"] }
        : {}
    ),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function extractResponsesTextConfig(payload: unknown): ResponsesTextConfig | undefined {
  return isRecord(payload) && isRecord(payload.text) ? payload.text : undefined;
}

export function extractResponsesServiceTier(payload: unknown): RemoteCompactionServiceTier | undefined {
  if (!isRecord(payload)) return undefined;
  switch (payload.service_tier) {
    case "auto":
    case "default":
    case "flex":
    case "scale":
    case "priority":
    case "fast":
    case "ultrafast":
      return payload.service_tier;
    default:
      return undefined;
  }
}

export function extractAssistantResponseId(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  const msg = message as AssistantMessageLike;
  if (msg.role !== "assistant") return undefined;
  if (msg.stopReason === "error" || msg.stopReason === "aborted") return undefined;
  return typeof msg.responseId === "string" && msg.responseId.trim()
    ? msg.responseId
    : undefined;
}

export function messageMatchesModel(message: unknown, model: ModelLike): boolean {
  if (!isRecord(message)) return false;
  return message.provider === model.provider && message.model === model.id;
}
