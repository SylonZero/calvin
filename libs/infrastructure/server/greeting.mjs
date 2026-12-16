/**
 * Session greeting — a short, time-aware spoken opener.
 *
 * Composed on the server so both apps greet the same way; the client supplies
 * the user's IANA time zone (Intl.DateTimeFormat().resolvedOptions().timeZone)
 * so "morning" and the clock match the user, not the server. An unknown or
 * invalid zone falls back to the server's local time.
 */

export function buildGreeting({ name = null, timeZone = null, now = new Date() } = {}) {
  let zone = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : undefined
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone || 'UTC' }).format(now)
  } catch {
    zone = undefined
  }
  const fmt = (opts) => new Intl.DateTimeFormat('en-GB', { timeZone: zone || 'UTC', ...opts }).format(now)
  const hour = Number(fmt({ hour: 'numeric', hour12: false }))
  const timeLabel = fmt({ hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\./g, '').toLowerCase()
  const dateLabel = fmt({ weekday: 'long', day: 'numeric', month: 'long' })
  const partOfDay = hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening'
  const first = typeof name === 'string' && name.trim() ? `, ${name.trim().split(/\s+/)[0]}` : ''
  return `Good ${partOfDay}${first}. It's ${timeLabel} on ${dateLabel}.`
}
