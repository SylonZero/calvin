/**
 * Bundled MLX inference client (v0.2.0) — calls the voice sidecar's
 * /infer/route and /infer/respond endpoints backed by an MLX model on Apple
 * Silicon. Plain fetch, short timeouts, errors surface to the caller so the
 * orchestrator can fall back to the deterministic path.
 */

export class LocalInferenceClient {
  constructor({ url, model = 'local', timeoutMs = 12000 } = {}) {
    if (!url) throw new Error('LocalInferenceClient requires url')
    this.url = String(url).replace(/\/$/, '')
    this.model = model
    this.timeoutMs = timeoutMs
  }

  async #post(path, body, timeoutMs = this.timeoutMs) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(`${this.url}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      if (!data?.ok) throw new Error(data?.error || 'inference failed')
      return data
    } finally {
      clearTimeout(timer)
    }
  }

  async route({ utterance, context }) {
    return this.#post('/infer/route', { utterance, context })
  }

  async respond({ utterance, intent, templateSpeech, detail = '', state = {} }) {
    return this.#post('/infer/respond', { utterance, intent, templateSpeech, detail, state })
  }
}
