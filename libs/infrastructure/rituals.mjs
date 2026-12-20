/**
 * Ritual skill files — plain markdown in `rituals/` that describe a guided
 * review flow: ordered steps, a spoken prompt for each step, the MCP calls a
 * step may make, and an exit criterion.
 *
 * Format:
 *
 *   ---
 *   id: spec-review
 *   title: Spec review
 *   role: Architect
 *   description: Section by section, lens, decide
 *   allowedTools: get_my_work, get_review_queue, get_spec, diff_spec, ...
 *   ---
 *
 *   ## 1. Pick a spec
 *   action: queue_top
 *   prompt: Which spec would you like to review?
 *   tools: get_review_queue, get_spec
 *   exit: One spec from the top three is in focus.
 *
 * The parser is intentionally tiny (no YAML dependency) so users can write
 * their own file. Tools listed in `allowedTools` are the only MCP calls the
 * ritual permits while it is running; a step's `tools` decide when it is done.
 * `action:` runs a built-in deterministic step (queue_top, diff, outline,
 * decide, needs_you, blocking, panel) so the ritual opens with real work
 * instead of reading instructions aloud.
 */

import fs from 'node:fs'
import path from 'node:path'

function splitList(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseFrontMatter(lines) {
  const meta = {}
  for (const line of lines) {
    const m = line.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/)
    if (!m) continue
    const key = m[1]
    const value = m[2].trim()
    if (key === 'allowedTools') meta.allowedTools = splitList(value.replace(/^\[|\]$/g, ''))
    else meta[key] = value
  }
  return meta
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

/**
 * Parse one ritual markdown file into a ritual object.
 * @param {string} text
 * @param {{ fileName?: string }} [opts]
 */
export function parseRitual(text, { fileName = '' } = {}) {
  const source = String(text || '').replace(/\r\n/g, '\n')
  let meta = {}
  let body = source
  const fm = source.match(/^---\n([\s\S]*?)\n---\n?/)
  if (fm) {
    meta = parseFrontMatter(fm[1].split('\n'))
    body = source.slice(fm[0].length)
  }
  const fallbackId = path.basename(fileName || 'ritual', '.md')
  const steps = []
  const blocks = body.split(/^##\s+/m).slice(1)
  for (const block of blocks) {
    const [headingLine, ...rest] = block.split('\n')
    const heading = headingLine.trim().replace(/^\d+[.)]\s*/, '')
    if (!heading) continue
    const fields = {}
    for (const line of rest) {
      const m = line.match(/^\s*([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/)
      if (m) fields[m[1].toLowerCase()] = m[2].trim()
    }
    steps.push({
      panel: fields.panel || '',
      id: fields.id || slugify(heading),
      title: heading,
      say: fields.say || fields.prompt || '',
      prompt: fields.prompt || fields.say || '',
      action: fields.action || '',
      tools: splitList(fields.tools),
      exit: fields.exit || '',
    })
  }
  if (!steps.length) throw new Error(`Ritual ${fileName || meta.id || '(unnamed)'} has no steps (expected "## 1. Step title" headings)`)
  return {
    id: meta.id || fallbackId || 'ritual',
    title: meta.title || meta.id || fallbackId || 'Ritual',
    role: meta.role || meta.lens || '',
    description: meta.description || '',
    allowedTools: Array.isArray(meta.allowedTools) && meta.allowedTools.length ? meta.allowedTools : [...new Set(steps.flatMap((s) => s.tools))],
    steps,
    source: fileName || null,
  }
}

/** Parse a list of { name, content } files, skipping any that fail to parse. */
export function parseRituals(files = []) {
  const rituals = []
  for (const f of files) {
    try {
      rituals.push(parseRitual(f.content, { fileName: f.name }))
    } catch {
      /* skip malformed files so one bad file doesn't break the others */
    }
  }
  return rituals
}

/** Load every *.md ritual file in a directory (sorted by file name). Missing dir → []. */
export function loadRitualsFromDir(dir) {
  if (!dir) return []
  let names = []
  try {
    names = fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.md'))
      .sort()
  } catch {
    return []
  }
  return parseRituals(names.map((name) => ({ name, content: fs.readFileSync(path.join(dir, name), 'utf8') })))
}

/**
 * Old and new phrasings for the same ritual (ids and files never change; the
 * displayed title did, and people still say the old words).
 */
const RITUAL_ALIASES = {
  'morning triage': 'morning-triage',
  'morning check in': 'morning-triage',
  'morning check-in': 'morning-triage',
  'queue walkthrough': 'queue-walkthrough',
  'queue-walk-through': 'queue-walkthrough',
  'review pass': 'queue-walkthrough',
  'walk the queue': 'queue-walkthrough',
  'plan a feature': 'plan-a-feature',
  'build a feature': 'plan-a-feature',
  'hand off to the harness': 'hand-off-to-harness',
  'hand off to claude code': 'hand-off-to-harness',
  'review what the harness did': 'review-what-the-harness-did',
  'what claude code built': 'review-what-the-harness-did',
  'what did claude code build': 'review-what-the-harness-did',
  'record a design note': 'record-a-design-note',
  'design note': 'record-a-design-note',
}

/** Every name a ritual answers to: its id, its title and its old/new aliases. */
export function ritualNames(ritual) {
  if (!ritual) return []
  const aliases = Object.entries(RITUAL_ALIASES)
    .filter(([, id]) => id === ritual.id)
    .map(([name]) => name)
  return [ritual.id, ritual.title, ...aliases].filter(Boolean)
}

/** Find a ritual by id, title or loose words ("spec review", "triage", "release"). */
export function findRitual(rituals = [], query) {
  const q = String(query || '').trim().toLowerCase()
  if (!rituals.length) return null
  if (!q) return rituals[0]
  const exact = rituals.find((r) => r.id.toLowerCase() === q || r.title.toLowerCase() === q)
  if (exact) return exact
  const aliasId = RITUAL_ALIASES[q.replace(/\s+/g, ' ')]
  if (aliasId) {
    const byAlias = rituals.find((r) => r.id.toLowerCase() === aliasId)
    if (byAlias) return byAlias
  }
  const tokens = q
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !['the', 'ritual', 'start', 'begin', 'run', 'please', 'run', 'a', 'an'].includes(w))
  let best = null
  let bestScore = 0
  for (const r of rituals) {
    const hay = `${r.id} ${r.title} ${r.role} ${r.description}`.toLowerCase()
    const score = tokens.filter((t) => hay.includes(t)).length
    if (score > bestScore) {
      best = r
      bestScore = score
    }
  }
  return best
}

/** The compact ritual state shown to the UI and kept in session context. */
export function ritualView(ritualState) {
  if (!ritualState) return null
  const steps = ritualState.steps || []
  return {
    id: ritualState.id,
    title: ritualState.title,
    role: ritualState.role || '',
    stepIndex: ritualState.stepIndex,
    total: steps.length,
    completed: Boolean(ritualState.completed),
    steps: steps.map((s, i) => ({
      id: s.id,
      title: s.title,
      status: ritualState.completed || i < ritualState.stepIndex ? 'done' : i === ritualState.stepIndex ? 'now' : 'todo',
    })),
  }
}

/** True when the active ritual allows this MCP tool call. */
export function ritualAllows(ritualState, toolName) {
  if (!ritualState) return true
  const allowed = ritualState.allowedTools || []
  return allowed.includes(toolName)
}

/** The step the ritual is currently on (null when completed). */
export function currentRitualStep(ritualState) {
  if (!ritualState || ritualState.completed) return null
  return ritualState.steps?.[ritualState.stepIndex] || null
}
