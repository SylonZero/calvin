/**
 * Bring-your-own-key cloud providers: Claude (Anthropic Messages API),
 * OpenAI (Chat Completions API), Fireworks (OpenAI-format endpoint) and
 * Fireworks Nexus (Anthropic-format endpoint). Plain fetch, no SDK; keys come
 * from the OS keychain (env/secret handle) and are never logged.
 *
 * All expose the same interface as the local providers plus `chatWithTools`
 * for the model-led tier, and declare capability metadata:
 *   { locality: 'cloud', toolCalling: true, streaming: true, defaultTier: 'model-led' }
 *
 * Anthropic-only request features (cache_control breakpoints,
 * output_config.effort, fallbacks + its beta header, and sending the model's
 * own thinking/providerContent blocks back untouched) are gated per provider
 * capability — never assumed from the wire format.
 */
export const CLOUD_PROVIDERS = new Set(['anthropic', 'openai', 'fireworks', 'nexus'])

export const FIREWORKS_BASE_URL = 'https://api.fireworks.ai/inference/v1'
export const NEXUS_BASE_URL = 'https://api.fireworks.ai/inference'

export const CLOUD_MODELS = {
  anthropic: [
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  ],
  openai: [
    { id: 'gpt-5.2', label: 'GPT-5.2' },
    { id: 'gpt-5-mini', label: 'GPT-5 mini' },
  ],
  // Fireworks model library ids: accounts/fireworks/models/<slug> (serverless
  // models) or accounts/fireworks/routers/<slug> (speed-tier routers, e.g.
  // -ultrafast). Prices for the eval are recorded in tools/eval-sitting.mjs.
  fireworks: [
    { id: 'accounts/fireworks/models/deepseek-v4p1-flash-1214', label: 'DeepSeek V4.1 Flash 1214' },
    { id: 'accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast', label: 'DeepSeek V4.1 Flash 1017 — Ultra-fast' },
    { id: 'accounts/fireworks/models/glm-5p3-flash', label: 'GLM 5.3 Flash' },
    { id: 'accounts/fireworks/models/kimi-k3p1-pro', label: 'Kimi K3.1 Pro' },
    { id: 'accounts/fireworks/models/glm-5p3', label: 'GLM 5.3' },
    { id: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3' },
  ],
  // Nexus accepts any supported model id across its Anthropic/OpenAI endpoints;
  // `auto` lets Nexus pick the serving model per turn.
  nexus: [
    { id: 'auto', label: 'Nexus Auto' },
    { id: 'accounts/fireworks/models/deepseek-v4p1-flash-1214', label: 'DeepSeek V4.1 Flash 1214' },
    { id: 'accounts/fireworks/models/kimi-k3p1-pro', label: 'Kimi K3.1 Pro' },
    { id: 'accounts/fireworks/models/glm-5p3', label: 'GLM 5.3' },
  ],
}

/** Friendly display names for local (bundled MLX) model ids. */
export const LOCAL_MODEL_LABELS = {
  'mlx-community/Qwen2.5-3B-Instruct-4bit': 'Qwen2.5 3B Instruct',
  'mlx-community/Qwen2.5-7B-Instruct-4bit': 'Qwen2.5 7B Instruct',
  'mlx-community/gemma-2-9b-it-4bit': 'Gemma 2 9B Instruct',
  'mlx-community/gemma-4-12B-it-OptiQ-4bit': 'Gemma 4 12B',
  'mlx-community/gemma-4-e2b-it-4bit': 'Gemma 4 E2B',
}

/**
 * Friendly label for a model id: the preset name when known, else a cleaned
 * slug. Used by /api/config and the UI's model chip ("Gemma 4 12B · on this
 * Mac", "Kimi K3.1 Pro · Fireworks"). Never returns a raw "accounts/..." path.
 */
export function friendlyModelLabel(model) {
  const id = String(model || '').trim()
  if (!id) return ''
  if (LOCAL_MODEL_LABELS[id]) return LOCAL_MODEL_LABELS[id]
  for (const list of Object.values(CLOUD_MODELS)) {
    const hit = list.find((m) => m.id === id)
    if (hit) return hit.label
  }
  // A bare serving-model slug from Nexus auto (e.g. "kimi-k3p1-pro",
  // "deepseek-v4p1-flash-1214-ultrafast").
  const bare = {
    'deepseek-v4p1-flash-1214': 'DeepSeek V4.1 Flash 1214',
    'deepseek-v4p1-flash-1214-ultrafast': 'DeepSeek V4.1 Flash 1214 — Ultra-fast',
    'deepseek-v4p1-flash-1017-ultrafast': 'DeepSeek V4.1 Flash 1017 — Ultra-fast',
    'glm-5p3-flash': 'GLM 5.3 Flash',
    'kimi-k3p1-pro': 'Kimi K3.1 Pro',
    'glm-5p3': 'GLM 5.3',
    'kimi-k3': 'Kimi K3',
  }
  if (bare[id]) return bare[id]
  const full = `accounts/fireworks/models/${id}`
  for (const list of Object.values(CLOUD_MODELS)) {
    const hit = list.find((m) => m.id === id || m.id === full)
    if (hit) return hit.label
  }
  const slug = id.split('/').pop() || id
  return slug
    .replace(/[-_]+/g, ' ')
    .replace(/\b(\d+)b\b/gi, '$1B')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim()
}

/** Where the model runs, in plain words for the chip. */
export function friendlyModelWhere({ provider = 'bundled-mlx' } = {}) {
  if (provider === 'anthropic') return 'Anthropic'
  if (provider === 'openai') return 'OpenAI'
  if (provider === 'fireworks' || provider === 'nexus') return 'Fireworks'
  if (provider === 'openai-compatible') return 'on this Mac'
  return 'on this Mac'
}

export const CLOUD_DEFAULT_MODELS = {
  anthropic: 'claude-sonnet-5-5',
  openai: 'gpt-5.2',
  fireworks: 'accounts/fireworks/models/deepseek-v4p1-flash-1214',
  nexus: 'auto',
}

export const CLOUD_CAPABILITIES = Object.freeze({
  locality: 'cloud',
  toolCalling: true,
  streaming: true,
  defaultTier: 'model-led',
})

/** Claude (Anthropic Messages API) supports every Anthropic-only feature. */
export const ANTHROPIC_CAPABILITIES = Object.freeze({
  ...CLOUD_CAPABILITIES,
  providerFormat: 'anthropic',
  anthropicCache: true,
  anthropicEffort: true,
  anthropicFallbacks: true,
  anthropicProviderContent: true,
})

/**
 * Fireworks Nexus speaks the Anthropic Messages format at /v1/messages, but
 * not every Anthropic-only field is supported there (Fireworks' compatibility
 * docs):
 *  - cache_control: documented as unsupported (no cache breakpoints);
 *  - output_config.effort: documented as mapped directly;
 *  - fallbacks + anthropic-beta: undocumented, so off by default;
 *  - signed thinking blocks / providerContent replay: undocumented, so off
 *    (content is rebuilt from text + tool_use blocks).
 */
export const NEXUS_CAPABILITIES = Object.freeze({
  ...CLOUD_CAPABILITIES,
  providerFormat: 'anthropic',
  anthropicCache: false,
  anthropicEffort: true,
  anthropicFallbacks: false,
  anthropicProviderContent: false,
})

/** OpenAI-format endpoints (OpenAI, Fireworks) take no Anthropic-only fields. */
export const OPENAI_CAPABILITIES = Object.freeze({
  ...CLOUD_CAPABILITIES,
  providerFormat: 'openai',
})

export const LOCAL_CAPABILITIES = Object.freeze({
  locality: 'local',
  toolCalling: false,
  streaming: false,
  defaultTier: 'routed',
})

/** Default conversation tier for a provider (routed for local, model-led for cloud). */
export function defaultTierFor({ provider = 'bundled-mlx', model = '' } = {}) {
  if (CLOUD_PROVIDERS.has(provider)) return 'model-led'
  // Local models under ~30B stay routed (including the 12B baseline).
  const m = String(model || '')
  const size = m.match(/(?:^|[-_/])(\d{1,3})[bB](?:[-_.]|$)/)
  if (size && Number(size[1]) >= 30) return 'model-led'
  return 'routed'
}

export function localityFor({ provider = 'bundled-mlx' } = {}) {
  return CLOUD_PROVIDERS.has(provider) ? 'cloud' : 'local'
}

function textFromBlocks(blocks) {
  return (blocks || []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('').trim()
}

/** Flatten a { stable, dynamic } system prompt (or a plain string) into one string. */
function flattenSystem(system) {
  if (!system) return ''
  if (typeof system === 'string') return system
  return [system.stable, system.dynamic].filter((s) => typeof s === 'string' && s).join('\n\n')
}

/** A tool result is an error when the tool returned a JSON object with a string `error` field. */
function toolResultIsError(content) {
  const text = String(content ?? '').trim()
  if (!text.startsWith('{')) return false
  try {
    const parsed = JSON.parse(text)
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.error === 'string' && parsed.error.length > 0)
  } catch {
    return false
  }
}

/**
 * OpenAI-format tool message content. OpenAI has no is_error flag on tool
 * messages, so an error result is flagged in the content as JSON { error } —
 * the same shape the model-led loop already uses for failed tools.
 */
function toolContentForOpenAi(content, isError = false) {
  const text = String(content ?? '')
  if (!isError || toolResultIsError(text)) return text
  return JSON.stringify({ error: text || 'tool failed' })
}

/** Map a neutral tool call ({ id, name, args }) to OpenAI's function-call shape. */
function toOpenAiToolCall(call) {
  if (call?.function && typeof call.function === 'object') return call
  return { id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }
}

/** Map OpenAI `finish_reason` onto the neutral stopReason the model-led loop understands. */
function mapFinishReason(reason) {
  switch (reason) {
    case 'length':
      return 'max_tokens'
    case 'content_filter':
      return 'refusal'
    case 'tool_calls':
    case 'function_call':
      return 'tool_use'
    case 'stop':
      return 'end_turn'
    default:
      return null
  }
}

/** Claude (Anthropic Messages API). */
export class AnthropicProvider {
  constructor({
    apiKey = '',
    model = 'claude-sonnet-5-5',
    baseUrl = 'https://api.anthropic.com',
    timeoutMs = 60000,
    fetchImpl = fetch,
    effort = 'low',
    id = 'anthropic',
    label = 'Claude (Anthropic)',
    authStyle = 'x-api-key',
    capabilities = null,
  } = {}) {
    if (!apiKey) throw new Error(id === 'anthropic' ? 'AnthropicProvider requires an API key' : `${label} requires an API key`)
    this.id = id
    this.label = label
    this.preset = null
    this.model = model
    this.apiKey = apiKey
    this.baseUrl = String(baseUrl || 'https://api.anthropic.com').replace(/\/$/, '')
    this.timeoutMs = timeoutMs
    this.fetchImpl = fetchImpl
    this.authStyle = authStyle
    // Explicit thinking effort: spoken turns are chat-like, so low by default
    // (less thinking, lower cost, faster first word). Set 'medium'/'high' to raise it.
    this.effort = effort || null
    this.capabilities = { ...ANTHROPIC_CAPABILITIES, ...(capabilities || {}) }
  }

  #headers() {
    const headers = { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' }
    if (this.authStyle === 'bearer') headers.Authorization = `Bearer ${this.apiKey}`
    else headers['x-api-key'] = this.apiKey
    // Server-side fallback beta header only where the provider supports fallbacks.
    if (this.capabilities.anthropicFallbacks) headers['anthropic-beta'] = 'server-side-fallback-2026-07-01'
    return headers
  }

  async #post(path, body) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: this.#headers(),
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const err = new Error(data?.error?.message || `${this.label} HTTP ${res.status}`)
        err.status = res.status
        err.provider = this.id
        throw err
      }
      return data
    } finally {
      clearTimeout(timer)
    }
  }

  async probe() {
    try {
      const data = await this.#post('/v1/messages', { model: this.model, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] })
      const who = this.id === 'anthropic' ? 'Claude' : this.label
      return { ok: true, detail: `${who} reachable · model ${data?.model || this.model}` }
    } catch (err) {
      const who = this.id === 'anthropic' ? 'Claude' : this.label
      return { ok: false, detail: `${who} not reachable: ${err?.message || err}` }
    }
  }

  async listModels() {
    return (CLOUD_MODELS[this.id] || CLOUD_MODELS.anthropic || []).map((m) => m.id)
  }

  /**
   * Anthropic system prompt blocks. A plain string is sent as-is; { stable, dynamic }
   * keeps the fixed prompt cacheable (cache_control on the stable block) and the
   * per-request part (e.g. the walkthrough's current item) after it, so changing
   * the dynamic part never invalidates the cached prefix. Providers without
   * prompt-cache support get the flattened prompt as one string.
   */
  static #systemBlocks(system) {
    if (!system) return null
    if (typeof system === 'string') return system
    const blocks = []
    if (system.stable) blocks.push({ type: 'text', text: system.stable, cache_control: { type: 'ephemeral' } })
    if (system.dynamic) blocks.push({ type: 'text', text: system.dynamic })
    return blocks.length ? blocks : null
  }

  async #messages({ system = '', messages = [], tools = null, maxTokens = 8000 }) {
    const caps = this.capabilities
    // Translate the neutral message protocol (assistant tool_calls, tool results)
    // into Anthropic content blocks.
    const converted = []
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (m.role === 'tool') {
        // Consecutive tool results belong in ONE user message, one tool_result
        // block each, in the order the model made the calls (parallel calls).
        const blocks = []
        while (i < messages.length && messages[i].role === 'tool') {
          const t = messages[i]
          const content = String(t.content ?? '')
          blocks.push({ type: 'tool_result', tool_use_id: t.tool_call_id, content, ...(toolResultIsError(content) || t.isError ? { is_error: true } : {}) })
          i++
        }
        i--
        converted.push({ role: 'user', content: blocks })
        continue
      }
      if (caps.anthropicProviderContent && m.role === 'assistant' && Array.isArray(m.providerContent) && m.providerContent.length) {
        // Send the model's own content back untouched: thinking blocks carry
        // signatures, and any edit breaks both the reasoning and the cache.
        // Only providers that declare support for it receive providerContent.
        converted.push({ role: 'assistant', content: m.providerContent })
        continue
      }
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
        const blocks = []
        if (m.content) blocks.push({ type: 'text', text: m.content })
        for (const c of m.tool_calls) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args || {} })
        converted.push({ role: 'assistant', content: blocks })
      } else {
        converted.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })
      }
    }
    const systemPayload = caps.anthropicCache ? AnthropicProvider.#systemBlocks(system) : flattenSystem(system) || null
    // Prompt caching (Anthropic, 5-minute default TTL, 4 breakpoints max):
    //  - the last tool carries the breakpoint for the whole tools block, so the
    //    tool list must be byte-identical on every request (same order, same
    //    descriptions, same schema key order — the caller sorts tools by name);
    //  - a { stable, dynamic } system puts the breakpoint on the fixed block;
    //  - the top-level cache_control is automatic caching: the API keeps the
    //    cache point at the end of the conversation and moves it forward, so
    //    tool rounds within a turn reuse everything before them.
    // Every field below is sent only when the provider declares it supports it.
    const body = {
      model: this.model,
      max_tokens: maxTokens,
      ...(caps.anthropicEffort && this.effort ? { output_config: { effort: this.effort } } : {}),
      // Server-side fallback: a safety refusal on this model is retried on a
      // fallback model instead of coming back empty.
      ...(caps.anthropicFallbacks ? { fallbacks: 'default' } : {}),
      ...(systemPayload ? { system: systemPayload } : {}),
      messages: converted,
      ...(tools && tools.length
        ? {
            tools: tools.map((t, i) => ({
              name: t.name,
              description: t.description || '',
              input_schema: t.inputSchema || { type: 'object', properties: {} },
              ...(caps.anthropicCache && i === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
            })),
            ...(caps.anthropicCache ? { cache_control: { type: 'ephemeral' } } : {}),
          }
        : {}),
    }
    return this.#post('/v1/messages', body)
  }

  async chatWithTools({ system = '', messages = [], tools = [], maxTokens = 8000 }) {
    const data = await this.#messages({ system, messages, tools, maxTokens })
    const blocks = data?.content || []
    const content = textFromBlocks(blocks)
    const toolCalls = blocks
      .filter((b) => b?.type === 'tool_use')
      .map((b) => ({ id: b.id, name: b.name, args: b.input || {} }))
    return {
      content,
      toolCalls,
      usage: data?.usage || null,
      model: data?.model || this.model,
      // end_turn | tool_use | max_tokens | refusal | stop_sequence
      stopReason: data?.stop_reason || null,
      ...(data?.stop_details ? { stopDetails: data.stop_details } : {}),
      // The raw content blocks (thinking included), to send back untouched on the
      // next round — only for providers that support replaying them.
      ...(this.capabilities.anthropicProviderContent ? { providerContent: blocks } : {}),
    }
  }
}

/** OpenAI (Chat Completions API). Also the base for Fireworks' OpenAI-format endpoint. */
export class OpenAiProvider {
  constructor({
    apiKey = '',
    model = 'gpt-5.2',
    baseUrl = 'https://api.openai.com/v1',
    timeoutMs = 60000,
    fetchImpl = fetch,
    id = 'openai',
    label = 'OpenAI',
    capabilities = null,
  } = {}) {
    if (!apiKey) throw new Error(id === 'openai' ? 'OpenAiProvider requires an API key' : `${label} requires an API key`)
    this.id = id
    this.label = label
    this.preset = null
    this.model = model
    this.apiKey = apiKey
    this.baseUrl = String(baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')
    this.timeoutMs = timeoutMs
    this.fetchImpl = fetchImpl
    this.capabilities = { ...OPENAI_CAPABILITIES, ...(capabilities || {}) }
  }

  async #post(path, body) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const err = new Error(data?.error?.message || `${this.label} HTTP ${res.status}`)
        err.status = res.status
        err.provider = this.id
        throw err
      }
      return data
    } finally {
      clearTimeout(timer)
    }
  }

  async probe() {
    try {
      const data = await this.#post('/chat/completions', { model: this.model, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] })
      return { ok: true, detail: `${this.label} reachable · model ${data?.model || this.model}` }
    } catch (err) {
      return { ok: false, detail: `${this.label} not reachable: ${err?.message || err}` }
    }
  }

  async listModels() {
    return (CLOUD_MODELS[this.id] || CLOUD_MODELS.openai || []).map((m) => m.id)
  }

  async chatWithTools({ system = '', messages = [], tools = [], maxTokens = 8000 }) {
    // Neutral protocol → OpenAI Chat Completions messages. Anthropic-only fields
    // (providerContent, cache_control, ...) are never forwarded here.
    const msgs = []
    const sysText = flattenSystem(system)
    if (sysText) msgs.push({ role: 'system', content: sysText })
    for (const m of messages) {
      if (m.role === 'tool') {
        // One tool message per tool call, in order (parallel calls each get
        // their own tool_call_id). Errors are flagged in the content as { error }.
        msgs.push({ role: 'tool', tool_call_id: m.tool_call_id, content: toolContentForOpenAi(m.content, m.isError) })
        continue
      }
      if (m.role === 'assistant') {
        const toolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length ? m.tool_calls.map(toOpenAiToolCall) : null
        msgs.push({ role: 'assistant', content: m.content ?? '', ...(toolCalls ? { tool_calls: toolCalls } : {}) })
        continue
      }
      msgs.push({ role: m.role === 'system' ? 'system' : 'user', content: m.content })
    }
    const body = {
      model: this.model,
      max_tokens: maxTokens,
      messages: msgs,
      ...(tools && tools.length
        ? {
            tools: tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description || '', parameters: t.inputSchema || { type: 'object', properties: {} } },
            })),
          }
        : {}),
    }
    const data = await this.#post('/chat/completions', body)
    const choice = data?.choices?.[0] || {}
    const msg = choice.message || {}
    const toolCalls = (msg.tool_calls || []).map((c) => {
      let args = {}
      try {
        args = c.function?.arguments ? JSON.parse(c.function.arguments) : {}
      } catch {
        args = {}
      }
      return { id: c.id, name: c.function?.name, args }
    })
    // finish_reason: 'length' is a cut-off (same handling as Anthropic
    // max_tokens: retry once with more room, never use the partial reply or
    // half-formed tool calls); 'content_filter' is a refusal.
    const stopReason = mapFinishReason(choice.finish_reason)
    return {
      content: typeof msg.content === 'string' ? msg.content.trim() : '',
      toolCalls,
      usage: data?.usage || null,
      model: data?.model || this.model,
      stopReason,
      ...(stopReason === 'refusal' ? { stopDetails: { category: 'content_filter' } } : {}),
    }
  }
}

/** Fireworks AI open models over the OpenAI-compatible Chat Completions API. */
export class FireworksProvider extends OpenAiProvider {
  constructor({
    apiKey = '',
    model = CLOUD_DEFAULT_MODELS.fireworks,
    baseUrl = FIREWORKS_BASE_URL,
    timeoutMs = 60000,
    fetchImpl = fetch,
  } = {}) {
    if (!apiKey) throw new Error('FireworksProvider requires an API key')
    super({ apiKey, model, baseUrl, timeoutMs, fetchImpl, id: 'fireworks', label: 'Fireworks' })
  }

  async listModels() {
    return (CLOUD_MODELS.fireworks || []).map((m) => m.id)
  }
}

/**
 * Fireworks Nexus — Fireworks' Anthropic-compatible Messages endpoint
 * (POST https://api.fireworks.ai/inference/v1/messages) with the Fireworks
 * key. Reuses the Claude provider with a base-URL/auth override; the
 * Anthropic-only fields it does not support are gated off by capability.
 */
export class NexusProvider extends AnthropicProvider {
  constructor({
    apiKey = '',
    model = CLOUD_DEFAULT_MODELS.nexus,
    baseUrl = NEXUS_BASE_URL,
    timeoutMs = 60000,
    fetchImpl = fetch,
    effort = 'low',
    capabilities = null,
  } = {}) {
    if (!apiKey) throw new Error('NexusProvider requires a Fireworks API key')
    super({
      apiKey,
      model,
      baseUrl,
      timeoutMs,
      fetchImpl,
      effort,
      id: 'nexus',
      label: 'Fireworks Nexus',
      authStyle: 'bearer',
      capabilities: { ...NEXUS_CAPABILITIES, ...(capabilities || {}) },
    })
  }

  async listModels() {
    return (CLOUD_MODELS.nexus || []).map((m) => m.id)
  }
}
