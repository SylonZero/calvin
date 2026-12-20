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

/** A draft spec: the four plain sections shown on the DRAFT card and written to CodePlans on yes. */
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
    body: specBody({ goal, inScope, outOfScope, doneWhen }),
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
  }
}
