/**
 * Rituals Calvin writes itself — markdown in the existing ritual format, built
 * from any completed factory loop (a built-in or learned ritual such as
 * planning a feature, a hand-off and its follow-up, a release check) or a
 * multi-step model-led session (≥3 tool steps). Every generated ritual is
 * validated with the existing parser and
 * every tool it names must be in the curated toolset; anything else is
 * rejected. The orchestrator reads the steps back and writes only on yes.
 */
import { parseRitual } from '../../infrastructure/rituals.mjs'

/** Deterministic step actions the orchestrator actually supports. */
export const RITUAL_STEP_ACTIONS = Object.freeze([
  'queue_top', 'diff', 'outline', 'discussion', 'decide', 'needs_you', 'blocking', 'panel',
  'project_setup', 'harness_review', 'handoff', 'design_note',
  'walkthrough_brief', 'walkthrough_item', 'walkthrough_close',
])

const ACTION_SET = new Set(RITUAL_STEP_ACTIONS)

export function slugifyId(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'learned-ritual'
}

function oneLine(text, max = 200) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, max)
}

function shortTitle(text, maxWords = 6) {
  const clean = oneLine(text).replace(/[?.!]+$/, '')
  const words = clean.split(' ').filter(Boolean).slice(0, maxWords)
  const title = words.join(' ')
  if (!title) return 'Step'
  return title.charAt(0).toUpperCase() + title.slice(1)
}

function toolSet(curatedTools) {
  if (curatedTools instanceof Set) return curatedTools
  return new Set(Array.isArray(curatedTools) ? curatedTools : [])
}

/** Render steps + frontmatter as ritual markdown (the format parseRitual reads). */
export function generateRitualMarkdown({ id, title, role = '', description = '', allowedTools = [], steps = [] }) {
  const lines = ['---', `id: ${oneLine(id || slugifyId(title))}`, `title: ${oneLine(title)}`]
  if (role) lines.push(`role: ${oneLine(role)}`)
  if (description) lines.push(`description: ${oneLine(description)}`)
  lines.push(`allowedTools: ${[...new Set(allowedTools)].join(', ')}`, '---', '')
  steps.forEach((step, i) => {
    lines.push(`## ${i + 1}. ${oneLine(step.title || step.id || `Step ${i + 1}`)}`)
    if (step.action) lines.push(`action: ${oneLine(step.action)}`)
    const prompt = oneLine(step.prompt || step.say || '')
    if (prompt) lines.push(`prompt: ${prompt}`)
    const tools = [...new Set(step.tools || [])]
    if (tools.length) lines.push(`tools: ${tools.join(', ')}`)
    lines.push(`exit: ${oneLine(step.exit || 'The step is complete.')}`, '')
  })
  return lines.join('\n')
}

/**
 * Build a ritual from a completed ritual run's state. Its steps are reused;
 * tools are narrowed to the curated toolset so the saved file can only ever
 * call tools the user's connectors actually offer.
 */
export function buildRitualFromCompletedRitual(ritualState, { curatedTools = [], title = null, id = null } = {}) {
  if (!ritualState) return null
  const curated = toolSet(curatedTools)
  const steps = []
  for (const s of ritualState.steps || []) {
    const tools = (s.tools || []).filter((t) => curated.has(t))
    const action = s.action && ACTION_SET.has(s.action) ? s.action : ''
    if (!tools.length && !action) continue
    steps.push({ title: s.title, prompt: s.prompt || s.say || s.title, action, tools, exit: s.exit || 'The step is complete.' })
  }
  if (!steps.length) return null
  const allowedTools = [...new Set([...(ritualState.allowedTools || []).filter((t) => curated.has(t)), ...steps.flatMap((s) => s.tools)])]
  const finalTitle = title || ritualState.title || 'Learned ritual'
  const finalId = id || slugifyId(ritualState.id || finalTitle)
  const markdown = generateRitualMarkdown({
    id: finalId,
    title: finalTitle,
    role: ritualState.role || 'Learned',
    description: ritualState.description || `Learned from your ${finalTitle} run`,
    allowedTools,
    steps,
  })
  return { markdown, id: finalId, title: finalTitle }
}

/**
 * Build a ritual from a multi-step session: each turn that used tools becomes
 * a step. Needs at least three successful tool steps overall, otherwise null.
 * @param {{ turns: Array<{utterance: string, tools: string[]}>, curatedTools?: Iterable<string>, title?: string, id?: string }} opts
 */
export function buildRitualFromSession({ turns = [], curatedTools = [], title = null, id = null } = {}) {
  const curated = toolSet(curatedTools)
  const steps = []
  let stepCount = 0
  for (const turn of turns) {
    const tools = [...new Set((turn.tools || []).filter((t) => curated.has(t)))]
    if (!tools.length) continue
    stepCount += (turn.tools || []).length
    const prompt = oneLine(turn.utterance, 300)
    steps.push({
      title: shortTitle(turn.utterance),
      prompt,
      action: '',
      tools,
      exit: `Answered from the tools (${tools.join(', ')}).`,
    })
  }
  if (stepCount < 3 || !steps.length) return null
  const allowedTools = [...new Set(steps.flatMap((s) => s.tools))]
  const finalTitle = title || 'Saved session ritual'
  const finalId = id || slugifyId(title || `session-${steps[0].title}`)
  const markdown = generateRitualMarkdown({
    id: finalId,
    title: finalTitle,
    role: 'Learned',
    description: `Learned from a ${stepCount}-step session`,
    allowedTools,
    steps,
  })
  return { markdown, id: finalId, title: finalTitle }
}

/**
 * Validate a ritual markdown: the existing parser must accept it, every
 * allowed tool (and every step tool) must be in the curated toolset, actions
 * must be ones the orchestrator runs, and the step count stays bounded.
 */
export function validateLearnedRitual(markdown, { curatedTools = [], maxSteps = 12 } = {}) {
  const curated = toolSet(curatedTools)
  const errors = []
  let ritual
  try {
    ritual = parseRitual(String(markdown || ''), { fileName: 'learned.md' })
  } catch (err) {
    return { ok: false, errors: [`The ritual does not parse: ${err?.message || err}`] }
  }
  if (!ritual.id || !ritual.title) errors.push('The ritual needs an id and a title.')
  if (!ritual.allowedTools.length) errors.push('allowedTools must list at least one curated tool.')
  for (const tool of ritual.allowedTools) {
    if (!curated.has(tool)) errors.push(`allowedTools includes "${tool}", which is not in the curated toolset.`)
  }
  if (ritual.steps.length > maxSteps) errors.push(`The ritual has ${ritual.steps.length} steps; the limit is ${maxSteps}.`)
  for (const step of ritual.steps) {
    if (step.action && !ACTION_SET.has(step.action)) errors.push(`Step "${step.title}" uses unknown action "${step.action}".`)
    if (!step.tools.length && !step.action) errors.push(`Step "${step.title}" needs tools or a supported action.`)
    for (const tool of step.tools) {
      if (!curated.has(tool)) errors.push(`Step "${step.title}" uses "${tool}", which is not in the curated toolset.`)
      else if (!ritual.allowedTools.includes(tool)) errors.push(`Step "${step.title}" uses "${tool}", which is not in allowedTools.`)
    }
  }
  if (errors.length) return { ok: false, errors, ritual }
  return { ok: true, errors: [], ritual }
}

/** Plain words for a tool, so read-backs never show raw tool names. */
const TOOL_LABELS = Object.freeze({
  get_my_work: "what's in flight",
  get_review_queue: 'your reviews',
  get_review: 'a review',
  get_spec: 'a spec',
  get_spec_outline: 'a spec outline',
  get_spec_section: 'a spec section',
  diff_spec: 'spec changes',
  get_code_plan: 'a plan',
  list_products: 'products',
  get_product: 'a product',
  list_assets: 'assets',
  get_asset: 'an asset',
  list_comments: 'comments',
  list_notifications: 'notifications',
  search: 'search',
  create_spec: 'draft a spec',
  update_spec: 'update a spec',
  create_code_plan: 'draft a plan',
  create_task: 'add tasks',
  record_design_note: 'record a design note',
  decide_review: 'record a decision',
  approve_spec: 'approve a spec',
  add_comment: 'add a comment',
  defer_review_item: 'defer a review',
  resolve_comment: 'resolve a comment',
  snooze_notifications: 'snooze notifications',
  mark_notifications_done: 'mark notifications done',
  list_sessions: 'coding sessions',
  get_session: 'a coding session',
  get_session_changes: 'what changed',
  get_repo: 'the repo',
  list_pull_requests: 'pull requests',
  list_changed_files: 'changed files',
  start_session: 'hand off to the coding agent',
  resume_session: 'resume the coding session',
  search_past_sessions: 'past conversations',
  remember_fact: 'remember a fact',
})

export function toolLabel(name) {
  return TOOL_LABELS[name] || String(name || '').replace(/[_.]+/g, ' ').trim()
}

/** Deterministic read-back of a ritual's steps before it is saved. */
export function ritualReadback(ritual, { verb = 'save this' } = {}) {
  const steps = (ritual.steps || []).map((s, i) => `${i + 1}. ${s.title}`).join('; ')
  const canUse = [...new Set((ritual.allowedTools || []).map(toolLabel))].join(', ')
  return `I'd ${verb} as a ritual: "${ritual.title}" — ${ritual.steps.length} step${ritual.steps.length === 1 ? '' : 's'}: ${steps}. It can use: ${canUse}.`
}

/**
 * "Improve ritual X": add a step (from the instruction when given) to a copy
 * of the ritual. The previous version is kept by the learned-ritual store.
 */
export function improveRitual({ ritual, instruction = null, curatedTools = null } = {}) {
  if (!ritual) return null
  const curated = curatedTools ? toolSet(curatedTools) : null
  const allowedTools = [...new Set((ritual.allowedTools || []).filter((t) => !curated || curated.has(t)))]
  const baseSteps = (ritual.steps || []).map((s) => ({
    title: s.title,
    prompt: s.prompt || s.say || s.title,
    action: s.action || '',
    tools: (s.tools || []).filter((t) => !curated || curated.has(t)),
    exit: s.exit || 'The step is complete.',
  }))
  const text = oneLine(instruction || '')
  const fallbackTools = baseSteps[baseSteps.length - 1]?.tools?.length ? baseSteps[baseSteps.length - 1].tools : allowedTools.slice(0, 2)
  const titleText = text.replace(/^(?:please\s+)?(?:add(?:ing)?|include|including)\s+(?:a\s+|an\s+)?step\s+(?:to|that|for)\s+/i, '').trim()
  const newStep = text
    ? { title: shortTitle(titleText || text), prompt: text, action: '', tools: fallbackTools.length ? fallbackTools : allowedTools.slice(0, 2), exit: `Done: ${oneLine(titleText || text, 80)}` }
    : { title: 'Refine', prompt: 'Review what we have so far and decide what to change next.', action: '', tools: fallbackTools.length ? fallbackTools : allowedTools.slice(0, 2), exit: 'Refined.' }
  const steps = [...baseSteps, newStep]
  const markdown = generateRitualMarkdown({
    id: ritual.id,
    title: ritual.title,
    role: ritual.role || 'Learned',
    description: ritual.description || '',
    allowedTools,
    steps,
  })
  return { markdown, id: ritual.id, title: ritual.title }
}
