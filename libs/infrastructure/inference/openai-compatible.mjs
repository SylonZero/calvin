/**
 * OpenAI-compatible inference provider — ONE implementation for every local
 * server that speaks the OpenAI API: Ollama, LM Studio, llama.cpp server and
 * any custom endpoint. Presets only supply a default base URL and label.
 *
 *   probe()       GET  {baseUrl}/models
 *   listModels()  GET  {baseUrl}/models
 *   route()       POST {baseUrl}/chat/completions (temperature 0, JSON prompt)
 *   respond()     POST {baseUrl}/chat/completions (spoken-text prompt)
 *
 * Plain fetch, no external SDK. Responses are parsed defensively and always
 * validated by the orchestrator's policy (policy.mjs).
 */

import { RESPOND_SYSTEM_PROMPT, ROUTE_SYSTEM_PROMPT, SUMMARIZE_SYSTEM_PROMPT, respondUserMessage, routeUserMessage } from './prompts.mjs'

export const OPENAI_COMPATIBLE_PRESETS = {
  ollama: { label: 'Ollama', baseUrl: 'http://localhost:11434/v1', description: 'Ollama local models (OpenAI-compatible API).' },
  lmstudio: { label: 'LM Studio', baseUrl: 'http://localhost:1234/v1', description: 'LM Studio local server.' },
  llamacpp: { label: 'llama.cpp', baseUrl: 'http://localhost:8080/v1', description: 'llama.cpp server (llama-server).' },
  custom: { label: 'OpenAI-compatible', baseUrl: null, description: 'Any other local OpenAI-compatible server.' },
}

export function resolveBaseUrl({ preset = null, baseUrl = null } = {}) {
  const explicit = typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim().replace(/\/$/, '') : null
  if (explicit) return explicit
  const p = preset && OPENAI_COMPATIBLE_PRESETS[preset]
  return p?.baseUrl || null
}

export function providerLabel({ provider = 'bundled-mlx', preset = null } = {}) {
  if (provider === 'anthropic') return 'Claude (Anthropic)'
  if (provider === 'openai') return 'OpenAI'
  if (provider === 'fireworks') return 'Fireworks'
  if (provider === 'nexus') return 'Fireworks Nexus'
  if (provider !== 'openai-compatible') return 'Bundled MLX'
  return OPENAI_COMPATIBLE_PRESETS[preset]?.label || 'OpenAI-compatible'
}

/** Extract a JSON object from a model reply that may be wrapped in prose or code fences. */
export function parseRouteContent(content) {
  const text = String(content || '')
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('no JSON object in model reply')
  const obj = JSON.parse(text.slice(start, end + 1))
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('model reply was not a JSON object')
  const intent = typeof obj.intent === 'string' ? obj.intent.trim() : ''
  if (!intent) throw new Error('missing intent')
  const args = obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args) ? obj.args : {}
  const confidence = Number(obj.confidence)
  const alternatives = (Array.isArray(obj.alternatives) ? obj.alternatives : [])
    .filter((alt) => alt && typeof alt === 'object' && typeof alt.intent === 'string' && alt.intent.trim())
    .slice(0, 2)
    .map((alt) => {
      const altConfidence = Number(alt.confidence)
      return {
        intent: alt.intent.trim(),
        args: alt.args && typeof alt.args === 'object' && !Array.isArray(alt.args) ? alt.args : {},
        confidence: Number.isFinite(altConfidence) ? Math.max(0, Math.min(1, altConfidence)) : 0,
        reason: typeof alt.reason === 'string' ? alt.reason.trim() : '',
      }
    })
  return {
    intent,
    args,
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0,
    reason: typeof obj.reason === 'string' ? obj.reason.trim() : '',
    ...(alternatives.length ? { alternatives } : {}),
  }
}

/** Extract { summary, points } from a model reply that should be a JSON object. */
export function parseSummaryContent(content) {
  const text = String(content || '')
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('no JSON object in summary reply')
  const obj = JSON.parse(text.slice(start, end + 1))
  return {
    summary: typeof obj.summary === 'string' ? obj.summary.trim() : '',
    points: Array.isArray(obj.points) ? obj.points.map((p) => String(p).trim()).filter(Boolean).slice(0, 3) : [],
  }
}

/** Light clean-up of a spoken reply; the orchestrator re-validates it. */
export function cleanReply(content) {
  let text = String(content || '').trim()
  text = text.replace(/^```[a-z]*\s*|\s*```$/gim, '').trim()
  if (text.length >= 2 && text[0] === text[text.length - 1] && (text[0] === '"' || text[0] === "'")) text = text.slice(1, -1).trim()
  return text
}

export class OpenAiCompatibleProvider {
  constructor({ baseUrl, apiKey = null, model = '', preset = null, timeoutMs = 20000 } = {}) {
    if (!baseUrl) throw new Error('OpenAiCompatibleProvider requires baseUrl')
    this.id = 'openai-compatible'
    this.preset = preset || null
    this.label = providerLabel({ provider: 'openai-compatible', preset: this.preset })
    this.baseUrl = String(baseUrl).replace(/\/$/, '')
    this.apiKey = apiKey || null
    this.model = model || ''
    this.timeoutMs = timeoutMs
  }

  #headers(extra = {}) {
    const headers = { ...extra }
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`
    return headers
  }

  async #request(path, { method = 'GET', body, timeoutMs = this.timeoutMs } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.#headers(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        const error = new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`)
        error.status = res.status
        throw error
      }
      return await res.json()
    } finally {
      clearTimeout(timer)
    }
  }

  /** Probe the server's model list. Never throws. */
  async probe() {
    try {
      const models = await this.listModels()
      return { ok: true, detail: `${this.label} reachable at ${this.baseUrl} · ${models.length} model${models.length === 1 ? '' : 's'}${models.length ? ` (${models.slice(0, 3).join(', ')}${models.length > 3 ? ', …' : ''})` : ''}` }
    } catch (err) {
      return { ok: false, detail: `Could not reach ${this.label} at ${this.baseUrl}: ${err?.message || err}` }
    }
  }

  async listModels() {
    const data = await this.#request('/models', { timeoutMs: Math.min(this.timeoutMs, 6000) })
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
    return list.map((m) => (typeof m === 'string' ? m : m?.id || m?.name)).filter(Boolean)
  }

  async #chat(systemPrompt, userMessage, maxTokens) {
    if (!this.model) throw new Error('No model selected for the OpenAI-compatible provider')
    const data = await this.#request('/chat/completions', {
      method: 'POST',
      body: {
        model: this.model,
        temperature: 0,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessage },
        ],
      },
    })
    const content = data?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) throw new Error('model returned an empty reply')
    return content
  }

  async route({ utterance, context }) {
    const content = await this.#chat(ROUTE_SYSTEM_PROMPT, routeUserMessage(utterance, context), 200)
    return parseRouteContent(content)
  }

  async respond({ utterance, intent, templateSpeech, detail = '', state = {}, offer = null }) {
    const content = await this.#chat(RESPOND_SYSTEM_PROMPT, respondUserMessage({ utterance, intent, templateSpeech, detail, state, offer }), 220)
    return { speech: cleanReply(content) }
  }

  async summarize({ title, version = null, subjectType = 'spec', reviewState = null, body = '' }) {
    const user = JSON.stringify({ title, version, subjectType, reviewState, body: String(body || '').slice(0, 2500) })
    const content = await this.#chat(SUMMARIZE_SYSTEM_PROMPT, user, 260)
    return parseSummaryContent(content)
  }
}
