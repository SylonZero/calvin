/**
 * Inference provider factory — builds the bundled-mlx or openai-compatible
 * implementation from the normalized inference settings.
 *
 * Returns null when inference is disabled or misconfigured (for example an
 * OpenAI-compatible provider without a base URL), so the orchestrator falls
 * back to the deterministic path.
 */

import { DEFAULT_INFERENCE, defaultModelForProvider } from '../config/settings-store.mjs'
import { BundledMlxProvider } from './bundled-mlx.mjs'
import { OpenAiCompatibleProvider, providerLabel, resolveBaseUrl } from './openai-compatible.mjs'
import { AnthropicProvider, CLOUD_PROVIDERS, FireworksProvider, NexusProvider, OpenAiProvider, defaultTierFor, friendlyModelLabel, friendlyModelWhere, localityFor } from './cloud.mjs'

export function bundledMlxUrl({ env = {}, voicePort = 4180 } = {}) {
  if (env.INFERENCE_URL) return String(env.INFERENCE_URL).replace(/\/$/, '')
  return `http://127.0.0.1:${env.VOICE_PORT || voicePort}`
}

/**
 * @param {object} config normalized inference settings ({ enabled, provider, preset, model, baseUrl, apiKey, timeoutMs })
 * @param {{ env?: object, voicePort?: number }} [ctx]
 * @returns {BundledMlxProvider | OpenAiCompatibleProvider | null}
 */
export function createInferenceProvider(config = {}, { env = {}, voicePort = 4180 } = {}) {
  const cfg = { ...DEFAULT_INFERENCE, ...config }
  if (cfg.enabled !== true) return null
  const timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : DEFAULT_INFERENCE.timeoutMs

  if (cfg.provider === 'anthropic') {
    if (!cfg.apiKey) return null
    return new AnthropicProvider({ apiKey: cfg.apiKey, model: defaultModelForProvider('anthropic', cfg.model), timeoutMs })
  }
  if (cfg.provider === 'openai') {
    if (!cfg.apiKey) return null
    return new OpenAiProvider({ apiKey: cfg.apiKey, model: defaultModelForProvider('openai', cfg.model), timeoutMs })
  }
  if (cfg.provider === 'fireworks') {
    if (!cfg.apiKey) return null
    return new FireworksProvider({ apiKey: cfg.apiKey, model: defaultModelForProvider('fireworks', cfg.model), ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}), timeoutMs })
  }
  if (cfg.provider === 'nexus') {
    if (!cfg.apiKey) return null
    return new NexusProvider({ apiKey: cfg.apiKey, model: defaultModelForProvider('nexus', cfg.model), ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}), timeoutMs })
  }

  if (cfg.provider === 'openai-compatible') {
    const baseUrl = resolveBaseUrl({ preset: cfg.preset, baseUrl: cfg.baseUrl })
    if (!baseUrl) return null
    return new OpenAiCompatibleProvider({
      baseUrl,
      apiKey: cfg.apiKey || null,
      model: cfg.model || '',
      preset: cfg.preset || 'custom',
      timeoutMs,
    })
  }

  return new BundledMlxProvider({
    url: bundledMlxUrl({ env, voicePort }),
    model: cfg.model || DEFAULT_INFERENCE.model,
    timeoutMs,
  })
}

/** Public provider description for /api/config and /api/settings (no secrets). */
export function describeInference(config = {}) {
  const cfg = { ...DEFAULT_INFERENCE, ...config }
  const baseUrl = cfg.provider === 'openai-compatible' ? resolveBaseUrl({ preset: cfg.preset, baseUrl: cfg.baseUrl }) : null
  return {
    enabled: cfg.enabled === true,
    provider: cfg.provider,
    preset: cfg.preset || null,
    model: cfg.model,
    baseUrl,
    timeoutMs: cfg.timeoutMs,
    label: providerLabel({ provider: cfg.provider, preset: cfg.preset }),
    modelLabel: friendlyModelLabel(cfg.model),
    where: friendlyModelWhere({ provider: cfg.provider }),
    // Where the model runs and how much it leads: cloud providers are model-led
    // and send project content off the machine; local models stay routed under ~30B.
    locality: localityFor({ provider: cfg.provider }),
    defaultTier: defaultTierFor({ provider: cfg.provider, model: cfg.model }),
    tier: CLOUD_PROVIDERS.has(cfg.provider) ? 'model-led' : cfg.tier || defaultTierFor({ provider: cfg.provider, model: cfg.model }),
  }
}
