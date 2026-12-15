/**
 * Optional local inference client + policy (v0.2.0).
 *
 * The voice sidecar exposes /infer/route and /infer/respond backed by an MLX
 * model on Apple Silicon. Everything here is advisory: results are validated
 * against the deterministic intent contract and any failure falls back to the
 * template path. The model never calls MCP tools and never records decisions.
 */

export const INFERABLE_INTENTS = new Set([
  'switch_product',
  'switch_asset',
  'list_products',
  'list_assets',
  'where_am_i',
  'who_owns',
  'dependencies',
  'search',
  'my_work',
  'needs_you',
  'in_flight',
  'watching',
  'panel',
  'review_queue',
  'review_section',
  'read_item',
  'next_item',
  'read_focus',
  'explain_why',
  'switch_lens',
])

/** Intents the deterministic gate owns; never inferred from the model. */
export const NEVER_INFERRED = new Set(['confirm', 'cancel', 'decide', 'provide_note', 'reset', 'help', 'empty'])

export const REVIEW_SECTIONS = new Set(['blocking', 'look_again', 'catch_up', 'requested', 'unrequested', 'optional'])
export const PANELS = new Set([
  'ownedAssets',
  'staleDeliveries',
  'reviewQueue',
  'coordination',
  'unlinkedSpecs',
  'plansAtRisk',
  'releaseReadiness',
  'mergedNotShipped',
])
export const LENSES = new Set(['developer', 'code_owner', 'architect', 'eng_manager'])

export const DEFAULT_MIN_CONFIDENCE = 0.55
export const MAX_SPEECH_CHARS = 600

/**
 * Validate a model route reply against the intent contract.
 * @returns {{ok: true, intent: string, args: object, confidence: number, reason: string} | {ok: false, reason: string}}
 */
export function validateInferredRoute(data, ctx = {}, { minConfidence = DEFAULT_MIN_CONFIDENCE } = {}) {
  if (!data || typeof data !== 'object') return { ok: false, reason: 'no data' }
  const intent = typeof data.intent === 'string' ? data.intent.trim() : ''
  if (!INFERABLE_INTENTS.has(intent)) return { ok: false, reason: `intent not inferable: "${intent}"` }

  const confidence = Number(data.confidence)
  if (!Number.isFinite(confidence) || confidence < minConfidence) {
    return { ok: false, reason: `low confidence (${Number.isFinite(confidence) ? confidence.toFixed(2) : 'n/a'})` }
  }

  const raw = data.args && typeof data.args === 'object' && !Array.isArray(data.args) ? data.args : {}
  const args = {}
  switch (intent) {
    case 'switch_product':
    case 'switch_asset':
    case 'search': {
      const q = typeof raw.query === 'string' ? raw.query.trim() : ''
      if (!q) return { ok: false, reason: 'missing query' }
      args.query = q.slice(0, 120)
      break
    }
    case 'who_owns':
    case 'dependencies': {
      args.query = typeof raw.query === 'string' && raw.query.trim() ? raw.query.trim().slice(0, 120) : null
      break
    }
    case 'my_work':
    case 'review_queue':
      args.all = raw.all === true
      break
    case 'review_section':
      if (!REVIEW_SECTIONS.has(raw.section)) return { ok: false, reason: `bad section: "${raw.section}"` }
      args.section = raw.section
      break
    case 'panel':
      if (!PANELS.has(raw.panel)) return { ok: false, reason: `bad panel: "${raw.panel}"` }
      args.panel = raw.panel
      break
    case 'switch_lens':
      if (!LENSES.has(raw.lens)) return { ok: false, reason: `bad lens: "${raw.lens}"` }
      if (Array.isArray(ctx.lenses) && ctx.lenses.length && !ctx.lenses.includes(raw.lens)) {
        return { ok: false, reason: `lens not available to this user: "${raw.lens}"` }
      }
      args.lens = raw.lens
      break
    case 'read_item': {
      const n = Number(raw.index)
      if (!Number.isInteger(n) || n < 0) return { ok: false, reason: `bad index: "${raw.index}"` }
      args.index = n
      break
    }
    default:
      break
  }
  return {
    ok: true,
    intent,
    args,
    confidence,
    reason: typeof data.reason === 'string' ? data.reason.slice(0, 200) : '',
  }
}

/** Accept a humanized reply only if it is clean, short, plain spoken text. */
export function acceptHumanizedSpeech(text, maxChars = MAX_SPEECH_CHARS) {
  if (typeof text !== 'string') return null
  let cleaned = text.trim()
  if (cleaned.length >= 2 && cleaned[0] === cleaned[cleaned.length - 1] && (cleaned[0] === '"' || cleaned[0] === "'")) {
    cleaned = cleaned.slice(1, -1).trim()
  }
  cleaned = cleaned.replace(/```[\s\S]*?```/g, '').replace(/\*\*|__|`/g, '')
  cleaned = cleaned.replace(/^\s*(?:[#>*\-•]|\d+\.)\s+/gm, '')
  cleaned = cleaned.replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  if (/^[{\[<]/.test(cleaned)) return null
  if (cleaned.length > maxChars) return null
  return cleaned
}

/** Compact session context sent to /infer/route. Never includes the API key or raw tool data. */
export function buildInferenceContext(ctx) {
  return {
    user: ctx.user?.name || null,
    lens: ctx.lens || ctx.defaultLens || null,
    lenses: ctx.lenses || [],
    product: ctx.activeProduct?.name || null,
    asset: ctx.activeAsset?.name || null,
    focusReview: ctx.focusReview
      ? { title: ctx.focusReview.title, subjectType: ctx.focusReview.subjectType, version: ctx.focusReview.version }
      : null,
    lastList: (ctx.lastList?.items || []).slice(0, 5).map((i) => i.title || i.name).filter(Boolean),
    pendingConfirmation: Boolean(ctx.pendingConfirmation),
  }
}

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
