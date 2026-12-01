import { GoogleGenAI, ContentListUnion } from '@google/genai';
import { env } from '../config/env.js';

/**
 * Google Gen AI SDK client initialized with the application Gemini API key.
 */
export const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

export interface StructuredGenerationParams {
  model?: string;
  systemInstruction?: string;
  contents: ContentListUnion;
  temperature?: number;
}

const GEMINI_REQUEST_TIMEOUT_MS = 20_000;
const MODEL_DISCOVERY_TTL_MS = 6 * 60 * 60 * 1000;

let discoveredModelsCache: { models: string[]; fetchedAt: number } | null = null;

function getConfiguredCandidateModels(overrideModel?: string): string[] {
  const envFallbacks = (env.GEMINI_FALLBACK_MODELS || 'gemini-3.5-flash-lite,gemini-3.8-flash')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  return [overrideModel, env.GEMINI_MODEL, ...envFallbacks].filter(
    (m, i, arr): m is string => Boolean(m) && arr.indexOf(m) === i
  );
}

/**
 * Dynamically queries Gemini's models.list() API when configured models are retired (404),
 * preferring active flash-lite and flash text/multimodal models.
 */
async function discoverActiveFlashModels(): Promise<string[]> {
  if (
    discoveredModelsCache &&
    Date.now() - discoveredModelsCache.fetchedAt < MODEL_DISCOVERY_TTL_MS
  ) {
    return discoveredModelsCache.models;
  }

  const discovered: string[] = [];
  try {
    const pager = await ai.models.list({ config: { pageSize: 50 } });
    for await (const m of pager) {
      const rawName = (m.name || '').replace(/^models\//, '');
      const lower = rawName.toLowerCase();
      const supportsGenerate =
        !Array.isArray(m.supportedActions) || m.supportedActions.includes('generateContent');

      if (
        supportsGenerate &&
        lower.includes('gemini') &&
        lower.includes('flash') &&
        !/(tts|image|embedding|audio|robotics|computer-use|live|aqa)/.test(lower)
      ) {
        discovered.push(rawName);
      }
    }
  } catch {
    return [];
  }

  // Prefer flash-lite first (cheaper/faster), then newer versions descending
  discovered.sort((a, b) => {
    const aLite = a.includes('lite') ? 0 : 1;
    const bLite = b.includes('lite') ? 0 : 1;
    if (aLite !== bLite) return aLite - bLite;
    return b.localeCompare(a);
  });

  discoveredModelsCache = { models: discovered.slice(0, 5), fetchedAt: Date.now() };
  return discoveredModelsCache.models;
}

async function tryGenerateWithModel(
  model: string,
  params: StructuredGenerationParams,
  responseMimeType?: 'application/json'
): Promise<string> {
  let attempts = 0;
  const maxAttempts = 2;

  while (attempts < maxAttempts) {
    attempts++;
    try {
      const response = await ai.models.generateContent({
        model,
        contents: params.contents,
        config: {
          ...(responseMimeType ? { responseMimeType } : {}),
          systemInstruction: params.systemInstruction,
          temperature: params.temperature ?? (responseMimeType ? 0.1 : 0.2),
          abortSignal: AbortSignal.timeout(GEMINI_REQUEST_TIMEOUT_MS),
        },
      });

      const text = response.text;
      if (!text) {
        throw new Error(`Gemini (${model}) returned an empty response`);
      }
      return text.trim();
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes('429') && attempts < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempts));
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Gemini (${model}) exhausted attempts`);
}

/**
 * Executes a Gemini generation call across configured fallback models, and automatically
 * discovers active Flash models via models.list() if configured models are retired (404).
 */
async function callGeminiWithFallback(
  params: StructuredGenerationParams,
  responseMimeType?: 'application/json'
): Promise<string> {
  const configured = getConfiguredCandidateModels(params.model);
  let lastError: unknown;
  let sawNotFound = false;

  for (const model of configured) {
    try {
      return await tryGenerateWithModel(model, params, responseMimeType);
    } catch (err: unknown) {
      lastError = err;
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes('404') || errMsg.includes('NOT_FOUND')) {
        sawNotFound = true;
      }
    }
  }

  if (sawNotFound) {
    const discovered = await discoverActiveFlashModels();
    for (const model of discovered) {
      if (configured.includes(model)) continue;
      try {
        return await tryGenerateWithModel(model, params, responseMimeType);
      } catch (err: unknown) {
        lastError = err;
      }
    }
  }

  const msg = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`Failed to generate content from Gemini across models: ${msg}`);
}

/**
 * Executes a Gemini call with enforced structured JSON output and fast model failover.
 */
export async function generateStructuredJson<T>(
  params: StructuredGenerationParams
): Promise<T> {
  const text = await callGeminiWithFallback(params, 'application/json');
  const cleaned = text.replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
  return JSON.parse(cleaned) as T;
}

/**
 * Executes a Gemini call returning plain text or markdown output with fast model failover.
 */
export async function generatePlainText(
  params: StructuredGenerationParams
): Promise<string> {
  return callGeminiWithFallback(params);
}
