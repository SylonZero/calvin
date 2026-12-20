/**
 * Live inference provider selection shared by the eval scripts.
 *
 *   CALVIN_EVAL_PROVIDER = anthropic (default) | openai | fireworks | nexus
 *   CALVIN_EVAL_MODEL    = model id (defaults per provider)
 *   CALVIN_EVAL_EFFORT   = thinking effort for Anthropic-format providers (low)
 *   CALVIN_EVAL_BASE_URL = optional base-URL override (e.g. a local mock server)
 *
 * Keys are read from the environment (ANTHROPIC_API_KEY, OPENAI_API_KEY,
 * FIREWORKS_API_KEY) and never logged.
 */
import { AnthropicProvider, CLOUD_DEFAULT_MODELS, FireworksProvider, NexusProvider, OpenAiProvider } from '../libs/infrastructure/inference/cloud.mjs'

export const EVAL_PROVIDERS = ['anthropic', 'openai', 'fireworks', 'nexus']

export function evalProviderId(env = process.env) {
  const p = String(env.CALVIN_EVAL_PROVIDER || 'anthropic').trim().toLowerCase()
  return EVAL_PROVIDERS.includes(p) ? p : 'anthropic'
}

export function defaultEvalModel(provider) {
  return CLOUD_DEFAULT_MODELS[provider] || 'claude-sonnet-5-5'
}

/** Recorded fixtures stay separate per provider so the Claude fixtures are never touched. */
export function fixturesPathFor(provider, baseName) {
  return provider === 'anthropic' ? `tools/${baseName}.json` : `tools/${baseName}.${provider}.json`
}

export function createEvalProvider({ provider, model, effort, baseUrl, env = process.env } = {}) {
  const which = provider || evalProviderId(env)
  const overrideBase = baseUrl || env.CALVIN_EVAL_BASE_URL || null
  const base = overrideBase ? { baseUrl: overrideBase } : {}
  const chosenModel = model || env.CALVIN_EVAL_MODEL || null
  const chosenEffort = effort || env.CALVIN_EVAL_EFFORT || 'low'

  if (which === 'openai') {
    const key = env.OPENAI_API_KEY
    if (!key) throw new Error('OPENAI_API_KEY is not set')
    return new OpenAiProvider({ apiKey: key, model: chosenModel || defaultEvalModel('openai'), ...base })
  }
  if (which === 'fireworks') {
    const key = env.FIREWORKS_API_KEY
    if (!key) throw new Error('FIREWORKS_API_KEY is not set (or use CALVIN_EVAL_PROVIDER=anthropic with ANTHROPIC_API_KEY)')
    return new FireworksProvider({ apiKey: key, model: chosenModel || defaultEvalModel('fireworks'), ...base })
  }
  if (which === 'nexus') {
    const key = env.FIREWORKS_API_KEY
    if (!key) throw new Error('FIREWORKS_API_KEY is not set (required by the nexus provider)')
    return new NexusProvider({ apiKey: key, model: chosenModel || defaultEvalModel('nexus'), effort: chosenEffort, ...base })
  }
  const key = env.ANTHROPIC_API_KEY
  if (!key) throw new Error('ANTHROPIC_API_KEY is not set (or set CALVIN_EVAL_PROVIDER=openai|fireworks|nexus with the matching key)')
  return new AnthropicProvider({ apiKey: key, model: chosenModel || defaultEvalModel('anthropic'), effort: chosenEffort, ...base })
}
