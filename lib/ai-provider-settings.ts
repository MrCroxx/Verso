import { normalizeTranslationPricing, type TranslationPricing } from "./translation-pricing.ts";

export type AiProvider = "openai" | "compatible";
export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";
export type VisionQuality = "compact" | "balanced" | "high";
export type VisionImageFormat = "jpeg" | "webp";

export type AiProviderSettings = {
  provider: AiProvider;
  endpoint: string;
  apiKey: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  visionQuality: VisionQuality;
  visionImageFormat: VisionImageFormat;
  updatedAt: number;
  pricing?: TranslationPricing;
};

export type PublicAiProviderSettings = Omit<AiProviderSettings, "apiKey"> & {
  configured: boolean;
  apiKeyConfigured: boolean;
  apiKeyHint: string;
};

export type AiProviderSettingsUpdate = {
  pricing?: TranslationPricing | null;
  provider: AiProvider;
  endpoint: string;
  apiKey?: string;
  clearApiKey?: boolean;
  model: string;
  reasoningEffort: ReasoningEffort;
  visionQuality?: VisionQuality;
  visionImageFormat?: VisionImageFormat;
};

export const DEFAULT_AI_PROVIDER_SETTINGS = {
  provider: "openai",
  endpoint: "https://api.openai.com/v1/responses",
  model: "gpt-5.6-luna",
  reasoningEffort: "medium",
  visionQuality: "balanced",
  visionImageFormat: "jpeg",
} satisfies Omit<AiProviderSettings, "apiKey" | "updatedAt">;

export const REASONING_EFFORTS = new Set<ReasoningEffort>(["none", "low", "medium", "high", "xhigh", "max"]);
export const VISION_QUALITIES = new Set<VisionQuality>(["compact", "balanced", "high"]);
export const VISION_IMAGE_FORMATS = new Set<VisionImageFormat>(["jpeg", "webp"]);

export const VISION_QUALITY_PROFILES: Record<VisionQuality, { maxDimension: number; jpegQuality: number }> = {
  compact: { maxDimension: 1280, jpegQuality: 78 },
  balanced: { maxDimension: 1440, jpegQuality: 80 },
  high: { maxDimension: 2200, jpegQuality: 88 },
};

export function publicAiProviderSettings(settings: AiProviderSettings | null): PublicAiProviderSettings {
  const apiKey = settings?.apiKey || "";
  return {
    provider: settings?.provider || DEFAULT_AI_PROVIDER_SETTINGS.provider,
    endpoint: settings?.endpoint || DEFAULT_AI_PROVIDER_SETTINGS.endpoint,
    model: settings?.model || DEFAULT_AI_PROVIDER_SETTINGS.model,
    reasoningEffort: settings?.reasoningEffort || DEFAULT_AI_PROVIDER_SETTINGS.reasoningEffort,
    visionQuality: settings?.visionQuality || DEFAULT_AI_PROVIDER_SETTINGS.visionQuality,
    visionImageFormat: settings?.visionImageFormat || DEFAULT_AI_PROVIDER_SETTINGS.visionImageFormat,
    updatedAt: settings?.updatedAt || 0,
    configured: Boolean(settings?.endpoint && settings.model && apiKey),
    apiKeyConfigured: Boolean(apiKey),
    apiKeyHint: apiKey ? `••••${apiKey.slice(-4)}` : "",
    ...(settings?.pricing && { pricing: settings.pricing }),
  };
}

export function normalizeAiProviderSettingsUpdate(
  value: unknown,
  existing: AiProviderSettings | null,
): AiProviderSettings | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Partial<AiProviderSettingsUpdate>;
  const provider = input.provider;
  const model = typeof input.model === "string" ? input.model.trim() : "";
  const reasoningEffort = input.reasoningEffort;
  const visionQuality = input.visionQuality ?? existing?.visionQuality ?? DEFAULT_AI_PROVIDER_SETTINGS.visionQuality;
  const visionImageFormat = input.visionImageFormat ?? existing?.visionImageFormat ?? DEFAULT_AI_PROVIDER_SETTINGS.visionImageFormat;
  const suppliedApiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const apiKey = input.clearApiKey ? "" : suppliedApiKey || existing?.apiKey || "";
  let endpoint = typeof input.endpoint === "string" ? input.endpoint.trim().replace(/\/$/, "") : "";

  if (provider !== "openai" && provider !== "compatible") return null;
  if (!REASONING_EFFORTS.has(reasoningEffort as ReasoningEffort)) return null;
  if (!VISION_QUALITIES.has(visionQuality)) return null;
  if (!VISION_IMAGE_FORMATS.has(visionImageFormat)) return null;
  if (!model || model.length > 200 || apiKey.length > 8192) return null;
  if (provider === "openai" && !endpoint) endpoint = DEFAULT_AI_PROVIDER_SETTINGS.endpoint;
  if (!endpoint || endpoint.length > 2048) return null;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  } catch {
    return null;
  }

  const sameModel = existing?.provider === provider && existing.endpoint === endpoint && existing.model === model;
  const pricing = input.pricing === undefined ? (sameModel ? existing?.pricing : undefined)
    : normalizeTranslationPricing(input.pricing);
  if (input.pricing != null && !pricing) return null;

  return {
    provider,
    endpoint,
    apiKey,
    model,
    reasoningEffort: reasoningEffort as ReasoningEffort,
    visionQuality,
    visionImageFormat,
    updatedAt: Date.now(),
    ...(pricing && { pricing }),
  };
}

export function aiProviderEndpoint(config: Pick<AiProviderSettings, "provider" | "endpoint">) {
  const raw = config.endpoint.trim().replace(/\/$/, "");
  if (!raw && config.provider === "openai") return DEFAULT_AI_PROVIDER_SETTINGS.endpoint;
  if (/\/(chat\/completions|responses)$/.test(raw)) return raw;
  return `${raw}/${config.provider === "openai" ? "responses" : "chat/completions"}`;
}
