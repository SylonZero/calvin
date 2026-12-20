/**
 * Desktop foreman notifier — polls the orchestrator's `/api/foreman/pending`
 * and raises one OS notification per queued foreman event while the window is
 * unfocused. Free of Electron imports so it can be unit-tested with a fake
 * fetch, fake focus state and fake notification sink; main.mjs wires it to
 * Electron's Notification.
 *
 * It only reads (peek) — claiming and showing the card stays with the UI.
 */

export function createForemanNotifier({
  fetchPending,
  fetchImpl = fetch,
  isFocused = () => true,
  showNotification = () => {},
  intervalMs = 5000,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  now = () => Date.now(),
} = {}) {
  const notified = new Map()
  let timer = null
  let inFlight = false

  async function loadPending() {
    if (typeof fetchPending === 'function') return fetchPending()
    const res = await fetchImpl(fetchPending)
    if (!res?.ok) return {}
    return res.json()
  }

  /** One poll. Returns the pending event when a notification was raised. */
  async function poll() {
    if (inFlight) return null
    inFlight = true
    try {
      const data = await loadPending()
      const pending = data?.pending || null
      if (!pending) return null
      if (isFocused()) return null
      const key = String(pending.id || `${pending.kind || 'event'}:${pending.ref || ''}:${pending.question || ''}`)
      if (notified.has(key)) return null
      notified.set(key, now())
      if (notified.size > 200) notified.delete(notified.keys().next().value)
      showNotification({
        title: 'Calvin',
        body: pending.question || pending.body || 'Calvin has an offer for you.',
        pending,
      })
      return pending
    } catch {
      return null
    } finally {
      inFlight = false
    }
  }

  function start() {
    if (timer) return
    timer = setIntervalImpl(() => {
      poll().catch(() => {})
    }, intervalMs)
    timer?.unref?.()
  }

  function stop() {
    if (timer) clearIntervalImpl(timer)
    timer = null
  }

  return { poll, start, stop, notified }
}
