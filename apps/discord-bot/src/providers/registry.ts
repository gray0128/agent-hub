import { createModels, createProvider, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { minimaxCnProvider } from "@earendil-works/pi-ai/providers/minimax-cn";
import type { BotConfig, LoggerPort, ModelCatalogEntry, ModelSpec, ProviderRegistryPort } from "../types";
import { createOmcProvider, type OmcProviderDeps, type OmcProviderHandle } from "./omc";

export const MINIMAX_M4_MODEL_ID = "MiniMax-M4";

export const MINIMAX_M4_THINKING_LEVEL_MAP = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max"
} as const;

export function buildMiniMaxM4Model(
  baseUrl: string,
  upstream?: Model<"anthropic-messages">
): Model<"anthropic-messages"> {
  return {
    ...(upstream ?? {}),
    type: "chat",
    id: MINIMAX_M4_MODEL_ID,
    name: upstream?.name ?? MINIMAX_M4_MODEL_ID,
    provider: "minimax-cn",
    api: "anthropic-messages",
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: upstream?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 262_144,
    compat: {
      ...(upstream?.compat ?? {}),
      forceAdaptiveThinking: true
    },
    thinkingLevelMap: { ...MINIMAX_M4_THINKING_LEVEL_MAP }
  };
}

export function mergeMiniMaxCnModels(
  upstreamModels: readonly Model<"anthropic-messages">[],
  baseUrl: string
): Model<"anthropic-messages">[] {
  const merged: Model<"anthropic-messages">[] = [];
  const seenIds = new Set<string>();
  let hasMiniMaxM4 = false;

  for (const model of upstreamModels) {
    if (seenIds.has(model.id)) continue;
    seenIds.add(model.id);

    if (model.id === MINIMAX_M4_MODEL_ID) {
      hasMiniMaxM4 = true;
      merged.push(buildMiniMaxM4Model(baseUrl, model));
    } else {
      merged.push({ ...model, baseUrl });
    }
  }

  if (!hasMiniMaxM4) {
    merged.push(buildMiniMaxM4Model(baseUrl));
  }

  return merged;
}

function createMiniMaxCnProvider(config: BotConfig): Provider<"anthropic-messages"> {
  const upstream = minimaxCnProvider();
  const mergedModels = mergeMiniMaxCnModels(upstream.getModels(), config.minimaxCnBaseUrl);

  return createProvider<"anthropic-messages">({
    id: "minimax-cn",
    name: upstream.name,
    baseUrl: config.minimaxCnBaseUrl,
    auth: {
      apiKey: {
        name: "MiniMax CN API key",
        resolve: async ({ signal }) => {
          signal.throwIfAborted();
          if (!config.minimaxCnApiKey) return undefined;
          return { auth: { apiKey: config.minimaxCnApiKey }, source: "env" };
        }
      }
    },
    models: mergedModels,
    api: anthropicMessagesApi()
  });
}

function toCatalogEntry(model: Model<Api>): ModelCatalogEntry {
  return {
    provider: String(model.provider),
    id: model.id,
    name: model.name,
    api: String(model.api),
    reasoning: model.reasoning,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens
  };
}

export interface ExtendedProviderRegistryPort extends ProviderRegistryPort {
  getRawModel(provider: string, modelId: string): Model<Api> | undefined;
}

export async function createProviderRegistry(
  config: BotConfig,
  logger: LoggerPort,
  deps?: OmcProviderDeps
): Promise<ExtendedProviderRegistryPort> {
  const models = deps?.models ?? createModels();

  const minimaxProvider = createMiniMaxCnProvider(config);
  models.setProvider(minimaxProvider);

  let omcHandle: OmcProviderHandle | undefined;
  if (config.omcBaseUrl) {
    omcHandle = createOmcProvider(config, logger, { ...deps, models });
    models.setProvider(omcHandle.provider);
    await omcHandle.refresh(true);
  }

  const isProviderConfigured = (providerId: string): boolean => {
    if (providerId === "minimax-cn") return config.minimaxCnApiKey !== undefined;
    if (providerId === "omc") return config.omcBaseUrl !== undefined && config.omcApiKey !== undefined;
    return false;
  };

  const listAvailableModels = (): readonly ModelCatalogEntry[] => {
    const entries: ModelCatalogEntry[] = [];
    if (isProviderConfigured("minimax-cn")) {
      for (const model of models.getModels("minimax-cn")) {
        entries.push(toCatalogEntry(model));
      }
    }
    if (isProviderConfigured("omc")) {
      for (const model of models.getModels("omc")) {
        entries.push(toCatalogEntry(model));
      }
    }
    return entries;
  };

  const hasModel = (provider: string, modelId: string): boolean => {
    if (!isProviderConfigured(provider)) return false;
    return models.getModel(provider, modelId) !== undefined;
  };

  const resolveModelSpec = (spec?: Partial<ModelSpec> | null): ModelSpec => {
    const providerRaw = spec?.provider?.trim() ?? "";
    const modelIdRaw = spec?.modelId?.trim() ?? "";

    if (providerRaw && modelIdRaw) {
      return { provider: providerRaw, modelId: modelIdRaw };
    }

    if (modelIdRaw) {
      const slashIdx = modelIdRaw.indexOf("/");
      if (slashIdx > 0 && slashIdx < modelIdRaw.length - 1) {
        const parsedProvider = modelIdRaw.slice(0, slashIdx).trim();
        const parsedModelId = modelIdRaw.slice(slashIdx + 1).trim();
        if (parsedProvider && parsedModelId) {
          return { provider: parsedProvider, modelId: parsedModelId };
        }
      }
      if (hasModel(config.defaultModel.provider, modelIdRaw)) {
        return { provider: config.defaultModel.provider, modelId: modelIdRaw };
      }
      const matched = listAvailableModels().find((entry) => entry.id === modelIdRaw);
      if (matched) {
        return { provider: matched.provider, modelId: matched.id };
      }
      return { provider: config.defaultModel.provider, modelId: modelIdRaw };
    }

    if (providerRaw) {
      if (providerRaw === config.defaultModel.provider) {
        return { provider: config.defaultModel.provider, modelId: config.defaultModel.modelId };
      }
      const firstForProvider = listAvailableModels().find((entry) => entry.provider === providerRaw);
      if (firstForProvider) {
        return { provider: firstForProvider.provider, modelId: firstForProvider.id };
      }
    }

    return {
      provider: config.defaultModel.provider,
      modelId: config.defaultModel.modelId
    };
  };

  const refreshOmc = async (force = false) => {
    if (!omcHandle) {
      return { ok: false, count: 0, error: "OMC_BASE_URL is not configured." };
    }
    return omcHandle.refresh(force);
  };

  const getRawModel = (provider: string, modelId: string): Model<Api> | undefined => {
    return models.getModel(provider, modelId);
  };

  return {
    models,
    refreshOmc,
    listAvailableModels,
    hasModel,
    resolveModelSpec,
    getRawModel
  };
}
