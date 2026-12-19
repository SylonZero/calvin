/**
 * Bundled MLX inference provider — calls the speech service's /infer/route and
 * /infer/respond endpoints backed by an MLX model on Apple Silicon (mlx-lm).
 *
 * Implements the shared InferenceProvider interface:
 *   id, label, preset, model, probe(), listModels(), route(), respond()
 *
 * Plain fetch, short timeouts; errors surface to the orchestrator so it can
 * fall back to the deterministic path.
 */

/** Curated models offered in the wizard/settings for the bundled runtime. */
export const BUNDLED_MLX_MODELS = [
  { id: 'mlx-community/Qwen2.5-3B-Instruct-4bit', label: 'Qwen2.5 3B Instruct (4-bit) — default', size: '~1.8 GB' },
  { id: 'mlx-community/Qwen2.5-7B-Instruct-4bit', label: 'Qwen2.5 7B Instruct (4-bit)', size: '~4.3 GB' },
  { id: 'mlx-community/gemma-2-9b-it-4bit', label: 'Gemma 2 9B Instruct (4-bit)', size: '~5.5 GB' },
  { id: 'mlx-community/gemma-4-12B-it-OptiQ-4bit', label: 'Gemma 4 12B Instruct (4-bit) — recommended for the harness', size: '~9.0 GB' },
  { id: 'mlx-community/gemma-4-e2b-it-4bit', label: 'Gemma 4 E2B Instruct (4-bit) — fast, low memory', size: '~3.6 GB' },
]

export const DEFAULT_BUNDLED_MODEL = BUNDLED_MLX_MODELS[0].id

export class BundledMlxProvider {
  constructor({ url, model = DEFAULT_BUNDLED_MODEL, timeoutMs = 20000 } = {}) {
    if (!url) throw new Error('BundledMlxProvider requires url')
    this.id = 'bundled-mlx'
    this.label = 'Bundled MLX'
    this.preset = null
    this.url = String(url).replace(/\/$/, '')
    this.model = model
    this.timeoutMs = timeoutMs
  }

  async #fetchJson(path, { method = 'GET', body, timeoutMs = this.timeoutMs } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(`${this.url}${path}`, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      if (!res.ok) {
        let detail = `HTTP ${res.status}`
        try {
          const err = await res.json()
          if (err?.detail) detail = `HTTP ${res.status}: ${err.detail}`
        } catch {
          /* ignore */
        }
        const error = new Error(detail)
        error.status = res.status
        throw error
      }
      return await res.json()
    } finally {
      clearTimeout(timer)
    }
  }

  async #post(path, body, timeoutMs = this.timeoutMs) {
    const data = await this.#fetchJson(path, { method: 'POST', body, timeoutMs })
    if (!data?.ok) throw new Error(data?.error || 'inference failed')
    return data
  }

  /** Check the speech service and its inference runtime. Never throws. */
  async probe() {
    try {
      const health = await this.#fetchJson('/health', { timeoutMs: Math.min(this.timeoutMs, 4000) })
      const inf = health?.inference || {}
      if (!inf.enabled) return { ok: false, detail: 'Bundled inference is disabled in the speech service (start with local inference enabled).' }
      const state = inf.loaded ? 'loaded' : inf.loading ? 'loading' : 'not loaded yet (downloads on first use)'
      return { ok: true, detail: `Speech service reachable · model ${inf.model || this.model} · ${state}${inf.error ? ` · error: ${inf.error}` : ''}`, version: health?.tts || undefined }
    } catch (err) {
      return { ok: false, detail: `Speech service not reachable at ${this.url}: ${err?.message || err}` }
    }
  }

  async listModels() {
    return BUNDLED_MLX_MODELS.map((m) => m.id)
  }

  async route({ utterance, context }) {
    return this.#post('/infer/route', { utterance, context })
  }

  async respond({ utterance, intent, templateSpeech, detail = '', state = {}, suggestions = [] }) {
    return this.#post('/infer/respond', { utterance, intent, templateSpeech, detail, state, suggestions })
  }

  async summarize({ title, version = null, subjectType = 'spec', reviewState = null, body = '' }) {
    return this.#post('/infer/summarize', { title, version, subjectType, reviewState, body: String(body || '').slice(0, 2500) })
  }
}

/** Backwards-compatible alias (v0.2.0 name). */
export const LocalInferenceClient = BundledMlxProvider
