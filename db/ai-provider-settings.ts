import type { AiProviderSettings } from "../lib/ai-provider-settings";
import { normalizeTranslationPricing } from "../lib/translation-pricing";
import { ensureStorageSchema, getStorage, hardenStoragePermissions } from "./books";

type AiProviderSettingsRow = {
  provider: string;
  endpoint: string;
  api_key: string;
  model: string;
  reasoning_effort: string;
  vision_quality: string;
  updated_at: number;
  pricing: string | null;
};

export async function getAiProviderSettings(): Promise<AiProviderSettings | null> {
  const { db } = getStorage();
  await ensureStorageSchema(db);
  const row = await db.prepare(`SELECT provider, endpoint, api_key, model, reasoning_effort, vision_quality, updated_at, pricing
    FROM ai_provider_settings
    WHERE id = 1`)
    .first<AiProviderSettingsRow>();
  if (!row) return null;
  return {
    provider: row.provider as AiProviderSettings["provider"],
    endpoint: row.endpoint,
    apiKey: row.api_key,
    model: row.model,
    reasoningEffort: row.reasoning_effort as AiProviderSettings["reasoningEffort"],
    visionQuality: row.vision_quality as AiProviderSettings["visionQuality"],
    updatedAt: Number(row.updated_at),
    ...(row.pricing && { pricing: normalizeTranslationPricing(JSON.parse(row.pricing)) }),
  };
}

export async function setAiProviderSettings(settings: AiProviderSettings) {
  const { db } = getStorage();
  await ensureStorageSchema(db);
  await db.prepare(`INSERT INTO ai_provider_settings
      (id, provider, endpoint, api_key, model, reasoning_effort, vision_quality, updated_at, pricing)
    VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
    ON CONFLICT(id) DO UPDATE SET
      provider = excluded.provider,
      endpoint = excluded.endpoint,
      api_key = excluded.api_key,
      model = excluded.model,
      reasoning_effort = excluded.reasoning_effort,
      vision_quality = excluded.vision_quality,
      updated_at = excluded.updated_at,
      pricing = excluded.pricing`)
    .bind(
      settings.provider,
      settings.endpoint,
      settings.apiKey,
      settings.model,
      settings.reasoningEffort,
      settings.visionQuality,
      settings.updatedAt,
      settings.pricing ? JSON.stringify(settings.pricing) : null,
    )
    .run();
  hardenStoragePermissions();
}
