/**
 * Bring-your-own-key cloud providers: Claude (Anthropic Messages API) and
 * OpenAI (Chat Completions API). Plain fetch, no SDK; keys come from the OS
 * keychain (env/secret handle) and are never logged.
 *
 * Both expose the same interface as the local providers plus `chatWithTools`
 * for the model-led tier, and declare capability metadata:
 *   { locality: 'cloud', toolCalling: true, streaming: true, defaultTier: 'model-led' }
 */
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
}

export const CLOUD_CAPABILITIES = Object.freeze({
  locality: 'cloud',
  toolCalling: true,
  streaming: true,
  defaultTier: 'model-led',
})

export const LOCAL_CAPABILITIES = Object.freeze({
  locality: 'local',
  toolCalling: false,
  streaming: false,
  defaultTier: 'routed',
})

/** Default conversation tier for a provider (routed for local, model-led for cloud). */
export function defaultTierFor({ provider = 'bundled-mlx', model = '' } = {}) {
  if (provider === 'anthropic' || provider === 'openai') return 'model-led'
  // Local models under ~30B stay routed (including the 12B baseline).
  const m = String(model || '')
  const size = m.match(/(?:^|[-_/])(\d{1,3})[bB](?:[-_.]|$)/)
  if (size && Number(size[1]) >= 30) return 'model-led'
  return 'routed'
}

export function localityFor({ provider = 'bundled-mlx' } = {}) {
  return provider === 'anthropic' || provider === 'openai' ? 'cloud' : 'local'
}

function textFromBlocks(blocks) {
  return (blocks || []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('').trim()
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

/** Claude (Anthropic Messages API). */
export class AnthropicProvider {
  constructor({ apiKey = '', model = 'claude-sonnet-5-5', baseUrl = 'https://api.anthropic.com', timeoutMs = 60000, fetchImpl = fetch, effort = 'low' } = {}) {
    if (!apiKey) throw new Error('AnthropicProvider requires an API key')
    this.id = 'anthropic'
    this.label = 'Claude (Anthropic)'
    this.preset = null
    this.model = model
    this.apiKey = apiKey
    this.baseUrl = String(baseUrl || 'https://api.anthropic.com').replace(/\/$/, '')
    this.timeoutMs = timeoutMs
    this.fetchImpl = fetchImpl
    // Explicit thinking effort: spoken turns are chat-like, so low by default
    // (less thinking, lower cost, faster first word). Set 'medium'/'high' to raise it.
    this.effort = effort || null
    this.capabilities = { ...CLOUD_CAPABILITIES }
  }

  async #post(path, body) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error?.message || `Anthropic HTTP ${res.status}`)
      return data
    } finally {
      clearTimeout(timer)
    }
  }

  async probe() {
    try {
      const data = await this.#post('/v1/messages', { model: this.model, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] })
      return { ok: true, detail: `Claude reachable · model ${data?.model || this.model}` }
    } catch (err) {
      return { ok: false, detail: `Claude not reachable: ${err?.message || err}` }
    }
  }

  async listModels() {
    return (CLOUD_MODELS.anthropic || []).map((m) => m.id)
  }

  /**
   * Anthropic system prompt blocks. A plain string is sent as-is; { stable, dynamic }
   * keeps the fixed prompt cacheable (cache_control on the stable block) and the
   * per-request part (e.g. the walkthrough's current item) after it, so changing
   * the dynamic part never invalidates the cached prefix.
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
      if (m.role === 'assistant' && Array.isArray(m.providerContent) && m.providerContent.length) {
        // Send the model's own content back untouched: thinking blocks carry
        // signatures, and any edit breaks both the reasoning and the cache.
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
    const systemBlocks = AnthropicProvider.#systemBlocks(system)
    // Prompt caching (Anthropic, 5-minute default TTL, 4 breakpoints max):
    //  - the last tool carries the breakpoint for the whole tools block, so the
    //    tool list must be byte-identical on every request (same order, same
    //    descriptions, same schema key order — the caller sorts tools by name);
    //  - a { stable, dynamic } system puts the breakpoint on the fixed block;
    //  - the top-level cache_control is automatic caching: the API keeps the
    //    cache point at the end of the conversation and moves it forward, so
    //    tool rounds within a turn reuse everything before them.
    const body = {
      model: this.model,
      max_tokens: maxTokens,
      ...(this.effort ? { output_config: { effort: this.effort } } : {}),
      // Server-side fallback: a safety refusal on this model is retried on a
      // fallback model instead of coming back empty.
      fallbacks: 'default',
      ...(systemBlocks ? { system: systemBlocks } : {}),
      messages: converted,
      ...(tools && tools.length
        ? {
            tools: tools.map((t, i) => ({
              name: t.name,
              description: t.description || '',
              input_schema: t.inputSchema || { type: 'object', properties: {} },
              ...(i === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
            })),
            cache_control: { type: 'ephemeral' },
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
      // end_turn | tool_use | max_tokens | refusal | stop_sequence
      stopReason: data?.stop_reason || null,
      ...(data?.stop_details ? { stopDetails: data.stop_details } : {}),
      // The raw content blocks (thinking included), to send back untouched on the next round.
      providerContent: blocks,
    }
  }
}

/** OpenAI (Chat Completions API). */
export class OpenAiProvider {
  constructor({ apiKey = '', model = 'gpt-5.2', baseUrl = 'https://api.openai.com/v1', timeoutMs = 60000, fetchImpl = fetch } = {}) {
    if (!apiKey) throw new Error('OpenAiProvider requires an API key')
    this.id = 'openai'
    this.label = 'OpenAI'
    this.preset = null
    this.model = model
    this.apiKey = apiKey
    this.baseUrl = String(baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')
    this.timeoutMs = timeoutMs
    this.fetchImpl = fetchImpl
    this.capabilities = { ...CLOUD_CAPABILITIES }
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
      if (!res.ok) throw new Error(data?.error?.message || `OpenAI HTTP ${res.status}`)
      return data
    } finally {
      clearTimeout(timer)
    }
  }

  async probe() {
    try {
      const data = await this.#post('/chat/completions', { model: this.model, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] })
      return { ok: true, detail: `OpenAI reachable · model ${data?.model || this.model}` }
    } catch (err) {
      return { ok: false, detail: `OpenAI not reachable: ${err?.message || err}` }
    }
  }

  async listModels() {
    return (CLOUD_MODELS.openai || []).map((m) => m.id)
  }

  async chatWithTools({ system = '', messages = [], tools = [], maxTokens = 800 }) {
    const msgs = [...(system ? [{ role: 'system', content: system }] : []), ...messages.map((m) => ({ role: m.role, content: m.content, ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}), ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}) }))]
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
    const msg = data?.choices?.[0]?.message || {}
    const toolCalls = (msg.tool_calls || []).map((c) => {
      let args = {}
      try {
        args = c.function?.arguments ? JSON.parse(c.function.arguments) : {}
      } catch {
        args = {}
      }
      return { id: c.id, name: c.function?.name, args }
    })
    return { content: typeof msg.content === 'string' ? msg.content.trim() : '', toolCalls, usage: data?.usage || null }
  }
}
