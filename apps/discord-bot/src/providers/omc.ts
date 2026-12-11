import {
  createProvider,
  type Model,
  type ModelInputModality,
  type MutableModels,
  type Provider,
  type ProviderStreams
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { redactSecrets } from "../redact";
import type { BotConfig, LoggerPort } from "../types";

export type OmcSupportedApi = "anthropic-messages" | "openai-completions" | "openai-responses";

export interface OmcProtocolRule {
  readonly prefix: string;
  readonly api: OmcSupportedApi;
}

export interface OmcRefreshResult {
  readonly ok: boolean;
  readonly count: number;
  readonly error?: string;
}

export interface OmcProviderHandle {
  readonly provider: Provider<OmcSupportedApi>;
  refresh(force?: boolean): Promise<OmcRefreshResult>;
  isCacheFresh(): boolean;
  getCachedModels(): readonly Model<OmcSupportedApi>[];
}

export interface OmcProviderDeps {
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly models?: MutableModels;
}

const DEFAULT_OMC_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_OMC_CONTEXT_WINDOW = 128_000;
const DEFAULT_OMC_MAX_TOKENS = 16_384;

export const DEEPSEEK_V41_FLASH_MODEL_ID = "deepseek-v4.1-flash";
export const DEEPSEEK_V41_FLASH_THINKING_LEVEL_MAP = {
  off: null,
  minimal: null,
  low: "low",
  medium: null,
  high: "high",
  xhigh: null,
  max: "max"
} as const;

const VALID_OMC_APIS: ReadonlySet<OmcSupportedApi> = new Set([
  "anthropic-messages",
  "openai-completions",
  "openai-responses"
]);

function normalizePrefix(rawPrefix: string): string {
  const stripped = rawPrefix.trim().replace(/\*+$/, "").trim().toLowerCase();
  if (!stripped) {
    throw new Error("OMC_PROTOCOL_RULES contains an empty model prefix.");
  }
  return stripped;
}

function assertValidOmcApi(rawApi: string): OmcSupportedApi {
  const normalized = rawApi.trim() as OmcSupportedApi;
  if (!VALID_OMC_APIS.has(normalized)) {
    throw new Error(
      `OMC_PROTOCOL_RULES has unsupported protocol "${rawApi}". Expected one of: anthropic-messages, openai-completions, openai-responses.`
    );
  }
  return normalized;
}

export function parseOmcProtocolRules(raw?: string): readonly OmcProtocolRule[] {
  if (raw === undefined) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const parsedRules: Array<{ readonly prefix: string; readonly api: OmcSupportedApi; readonly order: number }> = [];

  if (trimmed.startsWith("{")) {
    let jsonObj: unknown;
    try {
      jsonObj = JSON.parse(trimmed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`OMC_PROTOCOL_RULES is not valid JSON: ${msg}`);
    }
    if (jsonObj === null || typeof jsonObj !== "object" || Array.isArray(jsonObj)) {
      throw new Error("OMC_PROTOCOL_RULES JSON must be a plain object mapping prefix to protocol.");
    }
    let order = 0;
    for (const [key, val] of Object.entries(jsonObj)) {
      if (typeof val !== "string") {
        throw new Error(`OMC_PROTOCOL_RULES value for prefix "${key}" must be a string protocol.`);
      }
      parsedRules.push({
        prefix: normalizePrefix(key),
        api: assertValidOmcApi(val),
        order: order++
      });
    }
  } else {
    const parts = trimmed.split(",");
    let order = 0;
    for (const rawPart of parts) {
      const part = rawPart.trim();
      if (!part) {
        throw new Error("OMC_PROTOCOL_RULES contains an empty rule entry.");
      }
      const eqIdx = part.indexOf("=");
      if (eqIdx <= 0 || eqIdx >= part.length - 1) {
        throw new Error(`OMC_PROTOCOL_RULES entry "${part}" must use "prefix=protocol" format.`);
      }
      const prefixPart = part.slice(0, eqIdx);
      const apiPart = part.slice(eqIdx + 1);
      parsedRules.push({
        prefix: normalizePrefix(prefixPart),
        api: assertValidOmcApi(apiPart),
        order: order++
      });
    }
  }

  parsedRules.sort((a, b) => b.prefix.length - a.prefix.length || a.order - b.order);
  return parsedRules.map(({ prefix, api }) => ({ prefix, api }));
}

export function resolveOmcProtocol(
  modelId: string,
  customRules: readonly OmcProtocolRule[] = []
): OmcSupportedApi {
  const lower = modelId.trim().toLowerCase();
  for (const rule of customRules) {
    if (lower.startsWith(rule.prefix)) {
      return rule.api;
    }
  }

  if (lower.startsWith("claude") || lower.startsWith("minimax")) {
    return "anthropic-messages";
  }
  if (
    lower.startsWith("gpt-5") ||
    lower.startsWith("o1") ||
    lower.startsWith("o3") ||
    lower.startsWith("o4") ||
    lower.startsWith("codex") ||
    lower.includes("responses")
  ) {
    return "openai-responses";
  }
  return "openai-completions";
}

export function normalizeOmcBaseUrl(rawBaseUrl: string): string {
  return rawBaseUrl.trim().replace(/\/+$/, "");
}

export function resolveOmcModelBaseUrl(omcBaseUrl: string, api: OmcSupportedApi): string {
  const normalized = normalizeOmcBaseUrl(omcBaseUrl);
  if (api === "anthropic-messages") {
    return normalized.replace(/\/v1$/, "") || normalized;
  }
  return normalized;
}

export function buildOmcModelsEndpoint(omcBaseUrl: string): string {
  return `${normalizeOmcBaseUrl(omcBaseUrl)}/models`;
}

function inferOmcReasoning(modelId: string, rawReasoning: unknown): boolean {
  if (typeof rawReasoning === "boolean") return rawReasoning;
  return /^(?:claude|minimax|gpt-5|o1|o3|o4|codex)/i.test(modelId) || /(?:reason|think|-r1\b)/i.test(modelId);
}

function parseInputModalities(rawInput: unknown): ModelInputModality[] {
  if (Array.isArray(rawInput)) {
    const valid = rawInput.filter((item): item is ModelInputModality => item === "text" || item === "image");
    if (valid.length > 0) return valid;
  }
  return ["text", "image"];
}

function parsePositiveInt(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function buildOmcModel(
  rawEntry: Record<string, unknown>,
  omcBaseUrl: string,
  rules: readonly OmcProtocolRule[]
): Model<OmcSupportedApi> | null {
  const rawId = rawEntry["id"];
  if (typeof rawId !== "string") return null;
  const id = rawId.trim();
  if (!id) return null;

  const isDeepSeekV41Flash = id.toLowerCase() === DEEPSEEK_V41_FLASH_MODEL_ID;
  const api = resolveOmcProtocol(id, rules);
  const baseUrl = resolveOmcModelBaseUrl(omcBaseUrl, api);
  const rawName = rawEntry["name"];
  const name = typeof rawName === "string" && rawName.trim() ? rawName.trim() : id;
  const contextWindow = parsePositiveInt(
    rawEntry["contextWindow"] ?? rawEntry["context_window"],
    isDeepSeekV41Flash ? 1_000_000 : DEFAULT_OMC_CONTEXT_WINDOW
  );
  const maxTokens = parsePositiveInt(
    rawEntry["maxTokens"] ?? rawEntry["max_tokens"],
    isDeepSeekV41Flash ? 128_000 : DEFAULT_OMC_MAX_TOKENS
  );
  const reasoning = isDeepSeekV41Flash
    ? typeof rawEntry["reasoning"] === "boolean"
      ? rawEntry["reasoning"]
      : true
    : inferOmcReasoning(id, rawEntry["reasoning"]);

  return {
    type: "chat",
    id,
    name,
    api,
    provider: "omc",
    baseUrl,
    reasoning,
    input: parseInputModalities(rawEntry["input"]),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
    ...(isDeepSeekV41Flash
      ? { thinkingLevelMap: { ...DEEPSEEK_V41_FLASH_THINKING_LEVEL_MAP } }
      : {})
  };
}

function parseOmcModelsPayload(
  payload: unknown,
  omcBaseUrl: string,
  rules: readonly OmcProtocolRule[]
): Model<OmcSupportedApi>[] {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("OMC /models response must be a JSON object with a data array.");
  }
  const data = (payload as Record<string, unknown>)["data"];
  if (!Array.isArray(data)) {
    throw new Error("OMC /models response is missing a data array.");
  }

  const models: Model<OmcSupportedApi>[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const model = buildOmcModel(item as Record<string, unknown>, omcBaseUrl, rules);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models;
}

export function createOmcProvider(
  config: BotConfig,
  logger: LoggerPort,
  deps?: OmcProviderDeps
): OmcProviderHandle {
  if (!config.omcBaseUrl) {
    throw new Error("OMC_BASE_URL is required to create the omc provider.");
  }
  if (!config.omcApiKey) {
    throw new Error("OMC_API_KEY is required to create the omc provider.");
  }

  const omcBaseUrl = normalizeOmcBaseUrl(config.omcBaseUrl);
  const omcApiKey = config.omcApiKey;
  const rules = parseOmcProtocolRules(config.omcProtocolRulesRaw);
  const ttlMs = config.omcModelsTtlSec * 1000;
  const fetchFn = deps?.fetch ?? globalThis.fetch;
  const now = deps?.now ?? Date.now;
  const timeoutMs = deps?.timeoutMs ?? DEFAULT_OMC_FETCH_TIMEOUT_MS;
  const endpoint = buildOmcModelsEndpoint(omcBaseUrl);

  let cachedModels: Model<OmcSupportedApi>[] = [];
  let lastFetchedAtMs: number | null = null;

  const isCacheFresh = (): boolean => lastFetchedAtMs !== null && now() - lastFetchedAtMs < ttlMs;

  const fetchRemoteModels = async (callerSignal?: AbortSignal): Promise<readonly Model<OmcSupportedApi>[]> => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

    const response = await fetchFn(endpoint, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${omcApiKey}`,
        Accept: "application/json"
      },
      signal
    });

    if (!response.ok) {
      throw new Error(`OMC /models returned HTTP ${response.status}.`);
    }

    const payload: unknown = await response.json();
    const parsed = parseOmcModelsPayload(payload, omcBaseUrl, rules);
    cachedModels = parsed;
    lastFetchedAtMs = now();
    return cachedModels;
  };

  const apiMap: Partial<Record<OmcSupportedApi, ProviderStreams>> = {
    "anthropic-messages": anthropicMessagesApi(),
    "openai-completions": openAICompletionsApi(),
    "openai-responses": openAIResponsesApi()
  };

  const provider = createProvider<OmcSupportedApi>({
    id: "omc",
    name: "OMC",
    baseUrl: omcBaseUrl,
    auth: {
      apiKey: {
        name: "OMC API key",
        resolve: async ({ signal }) => {
          signal.throwIfAborted();
          return { auth: { apiKey: omcApiKey }, source: "env" };
        }
      }
    },
    models: [],
    fetchModels: async (context) => {
      if (!context.force && isCacheFresh()) {
        return cachedModels;
      }
      try {
        return await fetchRemoteModels(context.signal);
      } catch (err) {
        const safeError = redactSecrets(err instanceof Error ? err.message : String(err));
        logger.warn("omc_models_refresh_failed", {
          endpoint: redactSecrets(endpoint),
          error: safeError,
          retainedCachedCount: cachedModels.length
        });
        throw err;
      }
    },
    api: apiMap
  });

  const refresh = async (force = false): Promise<OmcRefreshResult> => {
    if (!force && isCacheFresh()) {
      return { ok: true, count: provider.getModels().length };
    }

    if (deps?.models) {
      try {
        const result = await deps.models.refresh({ providers: ["omc"], force });
        const err = result.errors.get("omc");
        if (err) {
          return {
            ok: false,
            count: provider.getModels().length,
            error: redactSecrets(err.message)
          };
        }
        return { ok: true, count: provider.getModels().length };
      } catch (err) {
        const safeError = redactSecrets(err instanceof Error ? err.message : String(err));
        logger.warn("omc_models_refresh_failed", {
          endpoint: redactSecrets(endpoint),
          error: safeError,
          retainedCachedCount: provider.getModels().length
        });
        return {
          ok: false,
          count: provider.getModels().length,
          error: safeError
        };
      }
    }

    if (!provider.refreshModels) {
      return { ok: true, count: provider.getModels().length };
    }

    try {
      await provider.refreshModels({
        allowNetwork: true,
        force,
        signal: new AbortController().signal,
        baseUrl: omcBaseUrl,
        publish: async (publication) => {
          publication.update?.();
          return true;
        }
      });
      return { ok: true, count: provider.getModels().length };
    } catch (err) {
      const safeError = redactSecrets(err instanceof Error ? err.message : String(err));
      return {
        ok: false,
        count: provider.getModels().length,
        error: safeError
      };
    }
  };

  return {
    provider,
    refresh,
    isCacheFresh,
    getCachedModels: () => [...cachedModels]
  };
}
