/**
 * Session greeting — beat 1: a part-of-day hello plus one sentence on the
 * situation, and the "Since you last looked" card.
 *
 * The clock time is never spoken or shown in the greeting (the part of day
 * stays). Composed on the server so both apps greet the same way; the client
 * supplies the user's IANA time zone so "morning" matches the user, not the
 * server. An unknown or invalid zone falls back to the server's local time.
 */

export function buildGreeting({ name = null, timeZone = null, now = new Date(), situation = null } = {}) {
  let zone = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : undefined
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone || 'UTC' }).format(now)
  } catch {
    zone = undefined
  }
  const fmt = (opts) => new Intl.DateTimeFormat('en-GB', { timeZone: zone || 'UTC', ...opts }).format(now)
  const hour = Number(fmt({ hour: 'numeric', hour12: false }))
  const partOfDay = hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening'
  const first = typeof name === 'string' && name.trim() ? `, ${name.trim().split(/\s+/)[0]}` : ''
  const hello = `Good ${partOfDay}${first}.`
  return situation ? `${hello} ${situation}`.trim() : hello
}

function countPhrase(n, one, many) {
  return `${n} ${n === 1 ? one : many}`
}

/**
 * One sentence on the situation from the desk snapshot: the decision waiting,
 * what is running, and how many things are waiting for review.
 */
export function buildSituation(desk) {
  if (!desk) return null
  if (desk.connections?.codeplans && desk.connections.codeplans !== 'ok') {
    return "Your spec registry (CodePlans) isn't answering right now, so I can't see what's waiting for you yet."
  }
  const rows = desk.queue?.rows || []
  const total = Number(desk.queue?.total || rows.length || 0)
  const blocking = rows.filter((r) => r.section === 'blocking')
  const running = (desk.sessions || []).filter((s) => s.status === 'running').length
  const parts = []
  if (blocking.length === 1) {
    parts.push(`One thing needs your decision: ${blocking[0].title}.`)
  } else if (blocking.length > 1) {
    parts.push(`${blocking.length} things need your decision, starting with ${blocking[0].title}.`)
  } else {
    parts.push('Nothing needs your decision right now.')
  }
  const runningLine = running === 0 ? 'Nothing is running' : running === 1 ? 'One thing is running' : `${running} things are running`
  const reviewLine = total === 0 ? 'nothing is waiting for review' : `${countPhrase(total, 'thing is', 'things are')} waiting for review`
  parts.push(`${runningLine}, and ${reviewLine}.`)
  return parts.join(' ')
}

/**
 * The "Since you last looked" card: waiting on you / running / changed / asked.
 */
export function buildDigestCard(desk) {
  if (!desk || (desk.connections?.codeplans && desk.connections.codeplans !== 'ok')) return null
  const rows = desk.queue?.rows || []
  const bySection = (sec) => rows.filter((r) => r.section === sec)
  const blocking = bySection('blocking')
  const changed = bySection('look_again')
  const asked = bySection('requested')
  const fresh = bySection('catch_up')
  const running = (desk.sessions || []).filter((s) => s.status === 'running')
  const items = [
    { key: 'waiting', label: 'Waiting on you', count: blocking.length, detail: blocking[0]?.title || 'Nothing needs your decision', section: 'blocking' },
    { key: 'running', label: 'Running', count: running.length, detail: running[0]?.title || 'Nothing is running', section: 'running' },
    { key: 'changed', label: 'Changed since you approved', count: changed.length + fresh.length, detail: (changed[0] || fresh[0])?.title || 'Nothing changed', section: 'look_again' },
    { key: 'asked', label: 'Asked by someone', count: asked.length, detail: asked[0]?.title || 'Nothing asked of you', section: 'requested' },
  ]
  return {
    type: 'digest',
    kindLabel: 'Since you last looked',
    title: 'Since you last looked',
    meta: `${Number(desk.queue?.total ?? rows.length) || 0} waiting for review`,
    rows: items,
  }
}

/** Greeting speech + digest card for a new session. */
export function buildSessionGreeting({ name = null, timeZone = null, now = new Date(), desk = null } = {}) {
  const speech = buildGreeting({ name, timeZone, now, situation: buildSituation(desk) })
  return { speech, card: buildDigestCard(desk) }
}
