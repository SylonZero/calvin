/**
 * Plain-language lines for review-queue rows and cards.
 *
 * CodePlans queue rows carry raw headlines and reason tags ("plan, version 2
 * is in flight or delivered with no approval; request review", "last required
 * reviewer"). Nothing Calvin shows or says should repeat those raw strings:
 * these helpers build one plain line per row from the row's own data (section,
 * subject type, version, running, delivery state, why tags).
 */

export const SECTION_LABELS = Object.freeze({
  blocking: 'Needs your decision',
  look_again: 'Changed since you approved',
  catch_up: 'New since you last looked',
  requested: 'Asked by someone',
  unrequested: 'No review yet',
  optional: 'Optional',
})

export function plainSectionLabel(section) {
  const key = String(section || '')
  if (SECTION_LABELS[key]) return SECTION_LABELS[key]
  return key.replace(/_/g, ' ')
}

export function subjectLabel(subjectType) {
  return subjectType === 'code_plan' ? 'Code plan' : subjectType === 'spec' ? 'Spec' : 'Item'
}

const WHY_PLAIN = {
  gated: 'This product is gated',
  required: 'Your review is required',
  'last required reviewer': 'Your decision is the last one it needs',
  mentioned: 'You were mentioned in a comment',
  'content changed': 'The content changed',
  'deferred until changed': 'It came back after you deferred it',
  'no decision': "You can't record a decision on this one",
}

/** One plain sentence describing a queue row (never the raw CodePlans headline). */
export function plainRowLine(row = {}) {
  const sec = String(row.section || '')
  const subject = subjectLabel(row.subjectType)
  const v = row.version !== null && row.version !== undefined ? ` v${row.version}` : ''
  const running = Boolean(row.running)
  const delivery = String(row.deliveryState || '').toLowerCase()
  const built = running ? 'being built' : /deliver|built|complete|shipped/.test(delivery) ? 'built' : 'in flight'
  switch (sec) {
    case 'blocking':
      return row.required === false ? 'Needs your decision' : "Can't go live until you decide"
    case 'look_again':
      return row.versionsBehind
        ? `Changed since you approved it · ${row.versionsBehind} version${row.versionsBehind === 1 ? '' : 's'} behind`
        : 'Changed since you approved it'
    case 'catch_up':
      return row.subjectType === 'code_plan'
        ? `${subject}${v} is ${built} but nobody has approved it`
        : `${subject}${v} is ${running ? 'being changed' : 'waiting'} but nobody has approved it`
    case 'unrequested':
      return `${subject}${v} has no review yet`
    case 'requested':
      return row.requestedByName ? `Asked of you by ${row.requestedByName}` : 'Waiting for your review'
    case 'optional':
      return 'Optional review'
    default:
      return row.verb ? `${String(row.verb)} ${subject.toLowerCase()}${v}` : 'Waiting for your review'
  }
}

/** Plain "why it matters" lines from the row's data (no raw reason tags). */
export function plainWhy(row = {}) {
  const why = Array.isArray(row.why) ? row.why : []
  const out = []
  for (const w of why) {
    const s = String(w || '').trim()
    if (!s) continue
    let plain = WHY_PLAIN[s.toLowerCase()]
    if (!plain) {
      const changed = s.match(/^(\d+)\s+versions?\s+changed$/i)
      if (changed) plain = `${changed[1]} version${changed[1] === '1' ? '' : 's'} changed since you approved`
    }
    if (!plain && /deferr/i.test(s)) plain = 'It came back after you deferred it'
    if (!plain && /mention/i.test(s)) plain = 'You were mentioned in a comment'
    if (!plain && /^blocks\s+(\d+)\s+(.+)$/i.test(s)) plain = `It blocks ${s.match(/^blocks\s+(\d+)\s+(.+)$/i)[1]} ${s.match(/^blocks\s+(\d+)\s+(.+)$/i)[2]}`
    if (!plain && /critical work item linked/i.test(s)) plain = 'A critical work item is linked'
    if (!plain && /high work item linked/i.test(s)) plain = 'A high-priority work item is linked'
    if (!plain && /changed/i.test(s)) plain = 'The content changed'
    if (!plain && /^(not started|in progress|draft|open)$/i.test(s)) continue
    out.push(plain || s.replace(/_/g, ' '))
  }
  if (!out.length) out.push(plainRowLine(row))
  return [...new Set(out)]
}

/** Effort → minutes for the review pass ("about N min left"). */
export function effortMinutes(effort) {
  const e = String(effort || '').toLowerCase()
  if (e === 'small' || e === 's' || e === 'low') return 5
  if (e === 'medium' || e === 'm' || e === 'normal') return 10
  if (e === 'large' || e === 'l' || e === 'high') return 20
  const n = Number(effort)
  if (Number.isFinite(n) && n > 0) return n
  return 5
}
