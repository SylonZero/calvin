/**
 * Deterministic feature drafts for "Build a feature" (plan-a-feature).
 *
 * A plan-a-feature request goes straight to a DRAFT spec card — goal, in
 * scope, out of scope, done when — with Yes / Edit / Not now. The draft is the
 * read-back: nothing is written until the user says yes. After the spec is
 * created, a DRAFT code plan card follows, then the hand-off draft.
 *
 * These helpers are pure so the wording and parsing are testable offline.
 */

const capitalize = (s) => {
  const t = String(s || '').trim()
  return t ? t[0].toUpperCase() + t.slice(1) : t
}

const sentence = (s) => {
  const t = String(s || '').trim().replace(/[.!?]+$/, '')
  return t ? `${t}.` : t
}

/**
 * Split a "plan a feature ..." request into product + feature.
 *   "for Codeplans Platform: let customers export their invoices as CSV"
 *   "Codeplans Platform — export invoices as CSV"
 *   "export invoices as CSV"
 */
export function parseFeatureRequest(topic) {
  let rest = String(topic || '')
    .trim()
    .replace(/^[:,\-–—]\s*/, '')
    .replace(/^(?:for|on|in)\s+/i, '')
    .trim()
  let productName = null
  const split = rest.match(/^(.+?)\s*(?::|—|–|\s-\s)\s*(.+)$/)
  if (split && split[1].trim().length <= 60 && split[2].trim()) {
    productName = split[1].trim()
    rest = split[2].trim()
  }
  const feature = rest.replace(/\s+/g, ' ').trim()
  return { productName, feature, title: titleFromFeature(feature) }
}

/** "let customers export their invoices as CSV" → "Export invoices as CSV". */
export function titleFromFeature(feature) {
  let t = String(feature || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:i want (?:to )?|we need (?:to )?|we want (?:to )?|please )/i, '')
    .replace(/^(?:let|allow|enable)\s+(?:customers?|users?|people|me|us|someone|the user)\s+(?:to\s+)?/i, '')
    .replace(/^(?:customers?|users?|people)\s+can\s+/i, '')
    .replace(/^(?:add|build|make)\s+(?:the\s+)?(?:ability|option|way)\s+to\s+/i, '')
    .replace(/^(?:be able to|able to)\s+/i, '')
    .replace(/^to\s+/i, '')
    .replace(/\btheir\s+/i, '')
    .trim()
  if (!t) return 'New feature'
  t = capitalize(t)
  if (t.length > 64) {
    const cut = t.slice(0, 64)
    t = `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 32)).trim()}…`
  }
  return t
}

/** "let customers export their invoices as CSV" → "Customers can export their invoices as CSV." */
export function outcomePhrase(feature) {
  const f = String(feature || '').replace(/\s+/g, ' ').trim()
  const m = f.match(/^(?:let|allow|enable)\s+(.+?)\s+(?:to\s+)?(\w.*)$/i)
  if (m) return sentence(capitalize(`${m[1]} can ${m[2]}`))
  return sentence(capitalize(f))
}

function specBody({ goal, inScope, outOfScope, doneWhen }) {
  return [
    '## Goal',
    '',
    goal,
    '',
    '## In scope',
    '',
    ...inScope.map((x) => `- ${x}`),
    '',
    '## Out of scope',
    '',
    ...outOfScope.map((x) => `- ${x}`),
    '',
    '## Done when',
    '',
    ...doneWhen.map((x) => `- ${x}`),
    '',
  ].join('\n')
}

/**
 * Phrases that only the template fallback produces (never on the model-led
 * tier). The template task titles ("Add tests for <feature>", ...) are checked
 * whole in the eval, so a model task like "Add tests for CSV output" is fine.
 */
export const TEMPLATE_PHRASES = Object.freeze([
  'The change needed for this',
  'Anything not described here',
  'Add the entry point for',
  'Build the server side of',
  'Handle edge cases for',
])

/** A draft spec (template fallback): the four plain sections on the DRAFT card, written on yes. */
export function draftSpec({ title, feature, productName = null }) {
  const goal = outcomePhrase(feature)
  const inScope = [`The change needed for this${productName ? ` in ${productName}` : ''}, end to end`]
  const outOfScope = ['Anything not described here — edit the draft to add or remove it']
  const doneWhen = [`${goal.replace(/\.$/, '')}, and it is covered by tests`]
  return {
    title,
    specType: 'feature',
    productName,
    goal,
    inScope,
    outOfScope,
    doneWhen,
    source: 'template',
    body: specBody({ goal, inScope, outOfScope, doneWhen }),
  }
}

// ---------- model-written drafts (model-led tier) ----------

const DRAFT_PLAIN_WORDS = 'Plain words only — never say "catch-up", "triage", "last required reviewer", "write-scoped key", "ratify", "API key" or "agent-recorded".'

/** System prompt for the spec-draft call: JSON only. */
export const SPEC_DRAFT_SYSTEM_PROMPT = `You are Calvin, drafting a short product spec for a solo builder's software factory. Reply with JSON only: no prose, no markdown fences, no comments. ${DRAFT_PLAIN_WORDS}`

/** System prompt for the plan-draft call: JSON only. */
export const PLAN_DRAFT_SYSTEM_PROMPT = `You are Calvin, drafting a short code plan for a solo builder's software factory. Reply with JSON only: no prose, no markdown fences, no comments. ${DRAFT_PLAIN_WORDS}`

/** The user prompt for the spec draft: the builder's sentence + product context. */
export function specDraftPrompt({ feature, title, productName = null, existingSpecs = [] }) {
  const specs = Array.isArray(existingSpecs) ? existingSpecs.filter(Boolean).slice(0, 4) : []
  return [
    `The builder asked for: "${feature}"`,
    `Title: ${title}`,
    productName ? `Product: ${productName}` : null,
    specs.length ? `Existing specs in this product (context only — do not copy them): ${specs.join('; ')}` : null,
    '',
    'Write the spec as JSON with exactly these fields:',
    '{"goal":"one sentence saying what the user can do","inScope":["2 to 4 concrete bullets"],"outOfScope":["1 to 3 concrete bullets"],"doneWhen":["2 to 3 testable bullets"]}',
    'Rules:',
    '- Be concrete: name the screen, button, route or behaviour to build (for example "Export button on the invoices list", "Date-range filter").',
    '- inScope has 2 to 4 bullets, outOfScope 1 to 3, doneWhen 2 to 3.',
    '- outOfScope names real things that are deliberately not included (for example "PDF export").',
    '- doneWhen bullets are testable checks (for example "A 50,000-row export finishes without timing out").',
    '- Each bullet is one short phrase, at most 120 characters: no numbering, no markdown, no leading dashes.',
  ]
    .filter(Boolean)
    .join('\n')
}

/** The user prompt for the plan draft: the spec's in-scope bullets + product context. */
export function planDraftPrompt({ title, feature, productName = null, spec = null }) {
  const inScope = Array.isArray(spec?.inScope) ? spec.inScope : []
  const outOfScope = Array.isArray(spec?.outOfScope) ? spec.outOfScope : []
  return [
    `The builder asked for: "${feature}"`,
    `Spec title: ${title}`,
    productName ? `Product: ${productName}` : null,
    spec?.goal ? `Spec goal: ${spec.goal}` : null,
    inScope.length ? `Spec in scope: ${inScope.join('; ')}` : null,
    outOfScope.length ? `Spec out of scope (do not plan these): ${outOfScope.join('; ')}` : null,
    '',
    'Write the code plan as JSON with exactly these fields:',
    '{"description":"one sentence saying what the plan delivers","tasks":[{"title":"concrete piece of work","priority":"high|medium|low"}]}',
    'Rules:',
    '- 3 to 6 tasks that follow directly from the spec\'s in-scope bullets, in the order they should be built.',
    '- Each task title is a concrete piece of work, at most 120 characters: no numbering, no markdown.',
    '- priority is one of "high", "medium" or "low".',
  ]
    .filter(Boolean)
    .join('\n')
}

/** Pull the first JSON object out of a model reply (tolerates fences and stray prose). */
function extractJsonObject(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : raw
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const value = JSON.parse(candidate.slice(start, end + 1))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

function cleanBullet(value, maxLen = 160) {
  if (typeof value !== 'string') return null
  const s = value
    .replace(/^[\s\-*•\d.)]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.;]+$/, '')
  if (!s || s.length > maxLen) return null
  return s
}

/**
 * A bullet list from the model: needs at least `min` valid bullets and no more
 * than a sane hard cap; a slightly long list is trimmed to `max` (the card
 * caps), a malformed one returns null so the caller falls back to the template.
 */
function bulletList(value, min, max, maxLen = 160) {
  if (!Array.isArray(value) || value.length < min || value.length > max + 4) return null
  const out = []
  for (const item of value) {
    const b = cleanBullet(item, maxLen)
    if (!b) return null
    out.push(b)
  }
  return out.slice(0, max)
}

/**
 * Validate the model's spec JSON: goal (one sentence), inScope 2–4, outOfScope
 * 1–3, doneWhen 2–3; non-empty and length-capped. Returns null on any failure
 * so the caller falls back to the template.
 */
export function parseSpecDraftJson(text) {
  const obj = extractJsonObject(text)
  if (!obj) return null
  const goal = typeof obj.goal === 'string' ? obj.goal.replace(/\s+/g, ' ').trim() : ''
  if (!goal || goal.length > 240) return null
  const inScope = bulletList(obj.inScope, 2, 4)
  const outOfScope = bulletList(obj.outOfScope, 1, 3)
  const doneWhen = bulletList(obj.doneWhen, 2, 3)
  if (!inScope || !outOfScope || !doneWhen) return null
  return { goal: sentence(goal), inScope, outOfScope, doneWhen }
}

/** Validate the model's plan JSON: 3–6 tasks with a title (≤140) and a priority. */
export function parsePlanDraftJson(text) {
  const obj = extractJsonObject(text)
  if (!obj) return null
  // 3 to 6 tasks; a list a little over is trimmed to 6, a malformed one falls back.
  if (!Array.isArray(obj.tasks) || obj.tasks.length < 3 || obj.tasks.length > 9) return null
  const tasks = []
  for (const t of obj.tasks.slice(0, 6)) {
    const rawTitle = typeof t === 'string' ? t : t && typeof t === 'object' ? t.title : null
    const title = cleanBullet(rawTitle, 140)
    if (!title) return null
    const p = String((t && typeof t === 'object' && t.priority) || 'medium').toLowerCase()
    const priority = ['low', 'medium', 'high', 'critical'].includes(p) ? p : 'medium'
    tasks.push({ title: capitalize(title), priority })
  }
  const description =
    typeof obj.description === 'string' && obj.description.trim() ? obj.description.replace(/\s+/g, ' ').trim().slice(0, 300) : null
  return { tasks, description }
}

/** Build the spec draft from validated model output, or the template when there is none. */
export function buildSpecDraft({ title, feature, productName = null, model = null }) {
  if (!model) return draftSpec({ title, feature, productName })
  const base = draftSpec({ title, feature, productName })
  return {
    ...base,
    goal: model.goal,
    inScope: model.inScope,
    outOfScope: model.outOfScope,
    doneWhen: model.doneWhen,
    source: 'model',
    body: specBody({ goal: model.goal, inScope: model.inScope, outOfScope: model.outOfScope, doneWhen: model.doneWhen }),
  }
}

/** Build the plan draft from validated model output, or the template when there is none. */
export function buildPlanDraft({ title, feature, productName = null, model = null }) {
  const base = draftPlan({ title, feature, productName })
  if (!model) return base
  return {
    ...base,
    description: model.description || base.description,
    tasks: model.tasks,
    source: 'model',
  }
}

/** Fold an edit instruction into the draft ("add a date range filter"). */
export function reviseSpecDraft(draft, instruction) {
  const text = sentence(capitalize(instruction))
  if (!text) return draft
  const inScope = [...(draft.inScope || []), text]
  return { ...draft, inScope, body: specBody({ goal: draft.goal, inScope, outOfScope: draft.outOfScope || [], doneWhen: draft.doneWhen || [] }) }
}

/** A draft code plan with a few plain tasks for the spec. */
export function draftPlan({ title, feature, productName = null }) {
  const lower = title ? title[0].toLowerCase() + title.slice(1) : 'the feature'
  const tasks = [
    { title: `Add the entry point for ${lower}`, priority: 'medium' },
    { title: `Build the server side of ${lower}`, priority: 'high' },
    { title: `Handle edge cases for ${lower}`, priority: 'medium' },
    { title: `Add tests for ${lower}`, priority: 'medium' },
  ]
  return {
    title,
    type: 'feature',
    productName,
    description: `Implements the "${title}" spec: ${outcomePhrase(feature)}`,
    tasks,
    source: 'template',
  }
}
