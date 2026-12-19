/**
 * Inference validation policy.
 *
 * Shared by every inference provider: results are advisory and validated
 * against the deterministic intent contract; any failure falls back to the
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
  'repeat',
  'clarify',
  'propose_decision',
  'read_reply',
  'diff_spec',
  'read_section',
  'defer_item',
  'start_ritual',
  'ritual_next',
  'ritual_status',
  'stop_ritual',
])

/** Intents the deterministic gate owns; never inferred from the model. */
export const NEVER_INFERRED = new Set([
  'confirm',
  'cancel',
  'decide',
  'provide_note',
  'reset',
  'help',
  'empty',
  'greeting',
  'affirm',
  'decline',
  'decline_offer',
  'repeat',
])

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
export const PROPOSED_DECISIONS = new Set(['approved', 'changes_requested', 'commented'])

/** Minimum confidence for any inferred route. */
export const DEFAULT_MIN_CONFIDENCE = 0.55
/** Broad catch-all intents that must never override a specific deterministic match. */
export const GENERIC_INTENTS = new Set(['my_work', 'needs_you', 'panel', 'search', 'list_assets', 'list_products', 'where_am_i'])
/** Minimum confidence for a model route to refine args of the same intent. */
export const OVERRIDE_CONFIDENCE = 0.8
/** Minimum confidence for a model route to change a known intent to a different one. */
export const DIFFERENT_INTENT_OVERRIDE_CONFIDENCE = 0.9
export const MAX_SPEECH_CHARS = 600
export const MAX_CLARIFY_OPTIONS = 4
export const MIN_CLARIFY_OPTIONS = 2
export const MAX_CLARIFY_OPTION_CHARS = 60
export const MAX_NOTE_CHARS = 500
export const MAX_QUERY_CHARS = 120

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
      args.query = q.slice(0, MAX_QUERY_CHARS)
      break
    }
    case 'who_owns':
    case 'dependencies': {
      args.query = typeof raw.query === 'string' && raw.query.trim() ? raw.query.trim().slice(0, MAX_QUERY_CHARS) : null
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
      if (!Number.isInteger(n) || n < -1) return { ok: false, reason: `bad index: "${raw.index}"` }
      args.index = n
      break
    }
    case 'clarify': {
      const options = (Array.isArray(raw.options) ? raw.options : [])
        .map((o) => (typeof o === 'string' ? o.trim().slice(0, MAX_CLARIFY_OPTION_CHARS) : ''))
        .filter(Boolean)
      if (options.length < MIN_CLARIFY_OPTIONS || options.length > MAX_CLARIFY_OPTIONS) {
        return { ok: false, reason: `clarify needs ${MIN_CLARIFY_OPTIONS}-${MAX_CLARIFY_OPTIONS} options` }
      }
      // Reject duplicate or near-duplicate options ("what needs attention" vs
      // "what needs my attention"): they are not a meaningful clarification.
      const norm = options.map((o) => o.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim())
      if (new Set(norm).size !== options.length) return { ok: false, reason: 'clarify options must be distinct' }
      for (let i = 0; i < norm.length; i++) {
        for (let j = i + 1; j < norm.length; j++) {
          const a = new Set(norm[i].split(' ').filter(Boolean))
          const b = new Set(norm[j].split(' ').filter(Boolean))
          const union = new Set([...a, ...b])
          const overlap = [...a].filter((w) => b.has(w)).length
          if (union.size && overlap / union.size > 0.7) return { ok: false, reason: 'clarify options must be meaningfully different' }
        }
      }
      args.options = options
      break
    }
    case 'start_ritual': {
      args.query = typeof raw.query === 'string' && raw.query.trim() ? raw.query.trim().slice(0, MAX_QUERY_CHARS) : null
      break
    }
    case 'diff_spec':
    case 'read_section': {
      args.query = typeof raw.query === 'string' && raw.query.trim() ? raw.query.trim().slice(0, MAX_QUERY_CHARS) : null
      break
    }
    case 'defer_item': {
      args.query = typeof raw.query === 'string' && raw.query.trim() ? raw.query.trim().slice(0, MAX_QUERY_CHARS) : null
      args.until = typeof raw.until === 'string' && raw.until.trim() ? raw.until.trim().slice(0, 80) : null
      break
    }
    case 'read_reply': {
      const query = typeof raw.query === 'string' && raw.query.trim() ? raw.query.trim().slice(0, MAX_QUERY_CHARS) : null
      const person = typeof raw.person === 'string' && raw.person.trim() ? raw.person.trim().slice(0, 80) : null
      args.query = query
      args.person = person
      break
    }
    case 'propose_decision': {
      const decision = typeof raw.decision === 'string' ? raw.decision.trim() : ''
      if (!PROPOSED_DECISIONS.has(decision)) return { ok: false, reason: `bad decision: "${decision}"` }
      const note = typeof raw.note === 'string' && raw.note.trim() ? raw.note.trim().slice(0, MAX_NOTE_CHARS) : null
      const query = typeof raw.query === 'string' && raw.query.trim() ? raw.query.trim().slice(0, MAX_QUERY_CHARS) : null
      if (!ctx.focusReview && !query) return { ok: false, reason: 'propose_decision needs a subject in focus or a query' }
      args.decision = decision
      args.note = note
      args.query = query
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

/**
 * Validate the top route, then fall back to the model's "alternatives" (up to
 * two) when the top route fails. Returns the first valid route.
 */
export function selectInferredRoute(data, ctx = {}, opts = {}) {
  const first = validateInferredRoute(data, ctx, opts)
  if (first.ok) return { ...first, alternative: false }
  const alternatives = Array.isArray(data?.alternatives) ? data.alternatives.slice(0, 2) : []
  for (const alt of alternatives) {
    const checked = validateInferredRoute(alt, ctx, opts)
    if (checked.ok) return { ...checked, alternative: true }
  }
  return first
}

/**
 * Decide whether an inferred route may replace the deterministic intent.
 * Shared by the orchestrator and the routing eval so both apply one policy:
 * - unknown deterministic: accept from 0.55
 * - gate-owned deterministic intents (confirm/decide/...) never yield
 * - broad generic intents never override a specific deterministic match
 * - same intent refines args from 0.8 (except read_item: keep the ordinal)
 * - a different intent needs 0.9
 */
export function chooseInferredRoute(deterministic, selected) {
  if (!selected?.ok) return { accept: false, reason: selected?.reason || 'no valid route' }
  const detIntent = deterministic?.intent || 'unknown'
  if (detIntent === 'unknown') {
    return selected.confidence >= DEFAULT_MIN_CONFIDENCE
      ? { accept: true, intent: selected.intent, args: selected.args, confidence: selected.confidence, alternative: selected.alternative, required: DEFAULT_MIN_CONFIDENCE }
      : { accept: false, confidence: selected.confidence, reason: `low confidence (${selected.confidence.toFixed(2)} < ${DEFAULT_MIN_CONFIDENCE})` }
  }
  if (NEVER_INFERRED.has(detIntent)) {
    return { accept: false, confidence: selected.confidence, reason: `deterministic intent "${detIntent}" is gate-owned` }
  }
  if (selected.intent !== detIntent && GENERIC_INTENTS.has(selected.intent)) {
    return { accept: false, confidence: selected.confidence, reason: `generic intent "${selected.intent}" cannot override deterministic "${detIntent}"` }
  }
  if (selected.intent === 'read_item' && detIntent === 'read_item') {
    return { accept: false, confidence: selected.confidence, reason: 'kept the deterministic read_item index' }
  }
  const required = selected.intent === detIntent ? OVERRIDE_CONFIDENCE : DIFFERENT_INTENT_OVERRIDE_CONFIDENCE
  if (selected.confidence >= required) {
    return { accept: true, intent: selected.intent, args: selected.args, confidence: selected.confidence, alternative: selected.alternative, required }
  }
  return { accept: false, confidence: selected.confidence, reason: `below override confidence (${selected.confidence.toFixed(2)} < ${required})` }
}

/** Validate a model summary for a spec/code plan brief. */
export function validateSummary(data) {
  if (!data || typeof data !== 'object') return { ok: false, reason: 'no data' }
  const summary = acceptHumanizedSpeech(data.summary, 420)
  if (!summary) return { ok: false, reason: 'missing or invalid summary' }
  const points = (Array.isArray(data.points) ? data.points : [])
    .map((p) => acceptHumanizedSpeech(p, 160))
    .filter(Boolean)
    .slice(0, 3)
  if (!points.length) return { ok: false, reason: 'missing points' }
  return { ok: true, summary, points }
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

/**
 * Strip trailing question sentences from a model-written reply. The closing
 * yes/no question is built deterministically from the pending offer, never by
 * the model.
 */
export function stripTrailingQuestions(text) {
  const parts = String(text || '').trim().match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || []
  while (parts.length && /\?\s*["')\]]*$/.test(parts[parts.length - 1])) parts.pop()
  return parts.join('').trim()
}

/** Compact session context sent to /infer/route. Never includes the API key or raw tool data. */
export function buildInferenceContext(ctx, { currentUtterance = null, deterministic = null } = {}) {
  const history = (ctx.history || [])
    .slice(-4)
    .map((h) => ({ role: h.role, text: String(h.text || '').slice(0, 160) }))
  if (currentUtterance != null) {
    const last = history[history.length - 1]
    if (last && last.role === 'user' && last.text === String(currentUtterance).slice(0, 160)) history.pop()
  }
  const products = (ctx.productsCache?.products || [])
    .slice(0, 20)
    .map((p) => ({ name: p.name, slug: p.slug }))
  const assets =
    ctx.assetsCache && ctx.activeProduct && ctx.assetsCache.productId === ctx.activeProduct.id
      ? (ctx.assetsCache.assets || []).slice(0, 25).map((a) => a.name).filter(Boolean)
      : []
  return {
    user: ctx.user?.name || null,
    lens: ctx.lens || ctx.defaultLens || null,
    lenses: ctx.lenses || [],
    product: ctx.activeProduct?.name || null,
    asset: ctx.activeAsset?.name || null,
    focusReview: ctx.focusReview
      ? { title: ctx.focusReview.title, subjectType: ctx.focusReview.subjectType, version: ctx.focusReview.version }
      : null,
    products,
    assets,
    lastList: (ctx.lastList?.items || []).slice(0, 5).map((i) => i.title || i.name).filter(Boolean),
    lastIntent: ctx.lastIntent ? { intent: ctx.lastIntent.intent, args: ctx.lastIntent.args || {} } : null,
    deterministic: deterministic ? { intent: deterministic.intent, args: deterministic.args || {} } : null,
    history: history.slice(-3),
    pendingConfirmation: Boolean(ctx.pendingConfirmation),
    pendingOffer: ctx.pendingOffer
      ? { intent: ctx.pendingOffer.intent, args: ctx.pendingOffer.args || {}, question: ctx.pendingOffer.question || null }
      : null,
  }
}
