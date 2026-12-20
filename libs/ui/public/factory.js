/* Calvin — the builder's software factory (v3 UI).
 *
 * The three-column desk + thread + side-panel shell, wired to the real server:
 *   GET  /api/config, /api/desk, /api/memory, /api/history, /api/foreman/pending
 *   POST /api/session, /api/turn (NDJSON stream), /api/foreman/claim, /api/memory
 *   PATCH/DELETE /api/memory/:id, PUT /api/settings/foreman, /api/settings/inference
 *   POST /api/settings/inference/models
 *
 * One conversation engine, three ways in: typed text, card/suggestion clicks
 * and voice (VoiceClient). Nothing here is mock data: every panel renders what
 * the server returned, and anything that writes goes through the server's
 * read-back + explicit-yes gate.
 */

import { VoiceClient } from '/voice-client.js'
import { createSettingsUi, DEFAULT_REGISTRIES, REGISTRY_COPY, registryCardsHtml } from '/settings.js'

const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches

const I = (p) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${p}</svg>`
const ICON = {
  check: I('<path d="M20 6 9 17l-5-5"/>'),
  arrow: I('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  alert: I('<circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/>'),
  mic: I('<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/>'),
  type: I('<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>'),
  click: I('<path d="m9 9 5 12 1.8-5.2L21 14Z"/><path d="M7.2 2.2 8 5.1M5.1 8l-2.9-.8M14 4.1 12 6.2M6.2 12l-2.1 2"/>'),
  search: I('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
  panel: I('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>'),
  x: I('<path d="M18 6 6 18M6 6l12 12"/>'),
  bell: I('<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0"/>'),
}
const VIA = { typed: `${ICON.type} typed`, voice: `${ICON.mic} said`, click: `${ICON.click} clicked`, keyboard: `${ICON.type} keyboard` }

const SECTION_ORDER = ['blocking', 'look_again', 'catch_up', 'requested']
// Friendly lens names shown in the UI. Developer / Code owner are internal
// lens ids and are never shown: developer reads as "A beginner", code owner as
// "Engineering manager".
const LENS_LABELS = { architect: 'Architect', eng_manager: 'Engineering manager', code_owner: 'Engineering manager', developer: 'A beginner', admin: 'Engineering manager', beginner: 'A beginner' }
const lensLabel = (l) => LENS_LABELS[l] || String(l || '').replace(/_/g, ' ')
const LENS_ORDER = ['architect', 'eng_manager', 'developer']
/** The lens chips to show: at most Architect · Engineering manager · A beginner, deduped. */
function lensChips(lenses) {
  const list = Array.isArray(lenses) && lenses.length ? lenses : LENS_ORDER
  const seen = new Set()
  const out = []
  for (const l of list) {
    const label = lensLabel(l)
    if (!label || seen.has(label)) continue
    seen.add(label)
    out.push({ value: l === 'code_owner' || l === 'beginner' ? 'developer' : l, label })
  }
  return out
}
// Friendly display name for the ritual role / lens eyebrow.
const ROLE_LABELS = { beginner: 'A beginner', 'code owner': 'Engineering manager', 'eng manager': 'Engineering manager', 'chief of staff': 'Engineering manager', developer: 'A beginner' }
const roleLabel = (r) => ROLE_LABELS[String(r || '').toLowerCase()] || lensLabel(r)
const KIND_FALLBACK = { blocking: 'Needs your decision', look_again: 'Changed since you approved', catch_up: 'New since you last looked', requested: 'Asked by someone' }

// ---------- state ----------
const S = {
  cfg: null,
  settingsUi: null,
  sessionId: null,
  user: null,
  state: null,
  desk: null,
  connDown: false,
  memory: { facts: [], history: [], caps: null, error: null },
  history: { q: '', matches: [], loading: false },
  thread: [],
  nextId: 1,
  suggestions: [],
  offers: [],
  foreman: null,
  pastOffers: [],
  offersOpen: true,
  panel: 'context',
  drawer: false,
  modelOpen: false,
  models: [],
  modelsFor: null,
  speakOn: true,
  cardsOn: true,
  voice: 'idle',
  vdetail: '',
  voiceMode: false,
  voiceConnected: false,
  voiceClient: null,
  busy: false,
  speakingTurnId: null,
  speakingWord: 0,
  speakTimer: null,
  micBusy: false,
  setupNeeded: false,
  setupProject: { name: '', repoPath: '', saved: false },
  registryPick: 'codeplans',
  setupChangeOpen: false,
  memEditing: null,
  memAdding: false,
  openHist: {},
  toastTimer: null,
  histTimer: null,
  lastPendingTurn: null,
  // Home is a real screen: 'home' | 'product' | 'conversation'
  view: 'home',
  productView: null,
  digestCard: null,
  products: [],
  productsLoaded: false,
  productMenuOpen: false,
  pausedMenuOpen: false,
  paletteOpen: false,
  paletteQuery: '',
  paletteIndex: 0,
  drawerView: null, // 'memory' | 'history' | 'offers' — the side panel opened from ⌘K / Settings
}

function toast(message, ms = 4000) {
  const el = $('toast')
  if (!el) return
  el.textContent = message
  el.hidden = false
  clearTimeout(S.toastTimer)
  S.toastTimer = setTimeout(() => (el.hidden = true), ms)
}

async function api(path, body, method) {
  const verb = method || (body === undefined ? 'GET' : 'POST')
  const res = await fetch(path, {
    method: verb,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error?.message || data.error || `HTTP ${res.status}`)
  return data
}

// ---------- voice state ----------
function setVoice(v, detail) {
  S.voice = v
  S.vdetail = detail || ''
  renderVoiceState()
}

function settleVoice() {
  if (S.state?.pendingConfirmation) return setVoice('waiting')
  if (S.voiceConnected) return setVoice('listening')
  if (S.voiceMode) return setVoice('idle')
  setVoice('idle')
}

function bargeIn() {
  if (S.speakTimer) clearInterval(S.speakTimer)
  S.speakTimer = null
  S.speakingTurnId = null
  S.speakingWord = 1e9
  S.voiceClient?.stopPlayback()
  renderThread()
  settleVoice()
}

// ---------- thread turns ----------
function pushTurn(turn) {
  turn.id = S.nextId++
  S.thread.push(turn)
  return turn
}

function speakTurn(turn) {
  const words = String(turn.say || '').split(/\s+/).filter(Boolean)
  S.speakingTurnId = turn.id
  S.speakingWord = 0
  if (S.speakTimer) clearInterval(S.speakTimer)
  S.speakTimer = null
  // The Speaking label and word animation only run while audio is actually
  // playing (voice mode with Speak replies on). Text-only mode settles quietly.
  const audioOn = S.speakOn && S.voiceConnected && !reduceMotion
  if (!audioOn || !words.length) {
    S.speakingWord = words.length
    S.speakingTurnId = null
    settleVoice()
    renderThread()
    return
  }
  setVoice('speaking')
  renderThread()
  S.speakTimer = setInterval(() => {
    if (S.speakingTurnId !== turn.id) return
    S.speakingWord++
    const sp = document.querySelector(`#say-${turn.id} .w:nth-child(${S.speakingWord})`)
    if (sp) sp.classList.add('on')
    if (S.speakingWord >= words.length) {
      clearInterval(S.speakTimer)
      S.speakTimer = null
      S.speakingTurnId = null
      settleVoice()
    }
  }, 70)
}

function markPendingTurn(result, spoken) {
  const prev = S.lastPendingTurn
  if (!prev) return
  const intent = result.intent
  if (intent === 'confirm') {
    prev.gateStatus = /^(Cancelled|There is nothing|That confirmation expired|Nothing)/i.test(String(spoken || '')) ? 'declined' : 'done'
    S.lastPendingTurn = null
  } else if (intent === 'cancel') {
    prev.gateStatus = 'declined'
    S.lastPendingTurn = null
  } else if (!result.state?.pendingConfirmation) {
    // The draft was superseded by an unrelated turn without a yes: not written.
    prev.gateStatus = 'declined'
    S.lastPendingTurn = null
  }
}

function applyResult(result) {
  if (!result) return
  // Spoken is what the voice reads (the full read-back for a confirmation);
  // the reply is the one short line shown in the thread. A turn without an
  // explicit reply (reply falls back to the developer detail) shows spoken.
  const spoken = result.spoken ?? result.speech ?? result.reply ?? ''
  const display = result.reply && result.reply !== result.detail ? result.reply : spoken
  if (result.state) S.state = result.state
  // Exit / home returns to the Home screen; anything that starts or resumes a
  // ritual stays in the conversation.
  if (result.intent === 'exit_ritual') {
    S.view = 'home'
    S.productView = null
  } else if (result.intent && result.intent !== 'empty') {
    S.view = 'conversation'
  }
  if (result.intent === 'confirm' && result.state?.ritual?.id === 'start-a-project') S.productsLoaded = false
  const pendingTurn = S.lastPendingTurn
  // A new DRAFT card replaces the previous proposal on screen: the old one was
  // not written (the server's reply says so once).
  if (pendingTurn && result.pending && result.card && result.intent !== 'confirm' && result.intent !== 'cancel') {
    pendingTurn.gateStatus = 'declined'
    S.lastPendingTurn = null
  }
  markPendingTurn(result, spoken)
  // A confirmed draft reads as finished: its DONE card says what happened
  // ("Handed off to Claude Code at 14:02.") instead of the confirm paragraph.
  if (pendingTurn && pendingTurn.gateStatus === 'done' && result.confirmationDone && pendingTurn.card) {
    const items = Array.isArray(pendingTurn.card.items)
      ? pendingTurn.card.items.map((it) => (it.label === 'Coding session' && /starts on yes/i.test(String(it.value || '')) ? { ...it, value: 'Claude Code · started' } : it))
      : pendingTurn.card.items
    pendingTurn.card = { ...pendingTurn.card, body: result.confirmationDone, done: true, ...(items ? { items } : {}) }
  }
  S.suggestions = Array.isArray(result.suggestions) ? result.suggestions : []
  S.offers = Array.isArray(result.offers) ? result.offers : []
  // A turn answered or cleared a proactive offer.
  if (S.state?.foremanOffer == null) S.foreman = null
  const inf = result.inference || null
  const turn = pushTurn({
    t: 'calvin',
    say: display,
    model: inf?.model || null,
    provider: inf?.provider || null,
    costUsd: Number.isFinite(Number(inf?.costUsd)) ? Number(inf.costUsd) : null,
    tier: inf?.tier || null,
    used: Boolean(inf?.used || inf?.route || inf?.respond),
    card: result.card || null,
    pending: Boolean(result.pending),
    gateStatus: result.pending ? 'pending' : null,
    intent: result.intent || null,
    toolCalls: Array.isArray(result.toolCalls) ? result.toolCalls : [],
    spoken: 0,
  })
  if (result.pending) {
    // A turn that keeps the same draft pending (e.g. "Edit — tell me what to change")
    // has no new card: the last proposal on screen is still the pending one.
    if (result.card || !S.lastPendingTurn) S.lastPendingTurn = turn
    setVoice('waiting')
    renderAll()
    return
  }
  S.lastPendingTurn = null
  $('caption').textContent = `Calvin: ${spoken}`
  speakTurn(turn)
}

// ---------- session ----------
async function refreshDesk() {
  if (!S.sessionId) return
  try {
    S.desk = await api(`/api/desk?sessionId=${encodeURIComponent(S.sessionId)}`)
    S.connDown = false
    if (S.desk?.foreman && S.cfg) S.cfg.foreman = S.desk.foreman
  } catch {
    /* keep the last desk snapshot */
  }
}

async function refreshMemory() {
  try {
    const res = await api('/api/memory')
    S.memory = { facts: Array.isArray(res.facts) ? res.facts : [], history: Array.isArray(res.history) ? res.history : [], caps: res.caps || null, error: null }
  } catch (err) {
    S.memory = { facts: [], history: [], caps: null, error: err.message }
  }
}

async function refreshProducts() {
  try {
    const res = await api('/api/products')
    S.products = Array.isArray(res.products) ? res.products : []
    S.productsLoaded = true
  } catch {
    if (!S.productsLoaded) S.products = []
  }
}

async function startSession({ keepSetup = false } = {}) {
  const cfg = S.cfg
  if (!cfg) return
  if (cfg.needsSetup || !cfg.users?.length) {
    S.setupNeeded = true
    S.view = 'conversation'
    if (!S.thread.some((t) => t.t === 'setup')) S.thread.push({ t: 'setup', id: S.nextId++ })
    renderAll()
    return
  }
  const userId = cfg.demoMode ? cfg.users[0].id || 'api-key' : cfg.users[0].id || 'api-key'
  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || null
    const res = await api('/api/session', { userId, timeZone })
    S.sessionId = res.sessionId
    S.user = res.user
    S.state = res.state
    S.setupNeeded = Boolean(keepSetup)
    S.view = keepSetup ? 'conversation' : 'home'
    S.productView = null
    S.digestCard = res.greetingCard || null
    S.thread = S.thread.filter((t) => t.t !== 'error' && (!keepSetup || t.t !== 'setup'))
    pushTurn({ t: 'calvin', say: res.greeting || `Session started as ${res.user?.name || 'you'}.`, model: null, card: res.greetingCard || null, spoken: 0 })
    await refreshDesk()
    await refreshMemory()
    await refreshProducts()
    renderAll()
    S.speakOn ? speakTurn(S.thread[S.thread.length - 1]) : settleVoice()
  } catch (err) {
    S.connDown = true
    S.thread.push({ t: 'error', id: S.nextId++, title: 'Couldn’t connect to CodePlans', body: `${err.message}. Check your CodePlans account in Settings, then try again.` })
    if (!S.thread.some((t) => t.t === 'setup')) S.thread.push({ t: 'setup', id: S.nextId++ })
    renderAll()
  }
}

async function sendTurn(text, { modality = 'text', via = 'typed', direct = null } = {}) {
  const utterance = String(text ?? '').trim()
  if (!utterance) return
  if (!S.sessionId) {
    toast('Start a session first — open Settings to connect CodePlans')
    return
  }
  if (S.busy) return
  if (S.speakingTurnId) bargeIn()
  S.busy = true
  // Sending anything leaves Home for the conversation.
  if (S.view !== 'conversation') S.view = 'conversation'
  S.productMenuOpen = false
  pushTurn({ t: 'user', text: utterance, via })
  setVoice('thinking', '')
  const thinking = { t: 'thinking', id: S.nextId++, ack: 'One moment.' }
  S.thread.push(thinking)
  renderThread()
  renderSugg()
  try {
    const res = await fetch('/api/turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // A direct action (Run a ritual, Exit, Resume, home) bypasses the router and the model.
      body: JSON.stringify({ sessionId: S.sessionId, modality, text: utterance, stream: true, ...(direct ? { direct } : {}) }),
    })
    let result = null
    if (res.ok && res.body) {
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''
        for (const line of lines) {
          if (!line.trim()) continue
          let msg
          try {
            msg = JSON.parse(line)
          } catch {
            continue
          }
          if (msg.type === 'ack' && msg.text) {
            thinking.ack = msg.text
            setVoice('thinking', msg.text)
            renderThread()
          } else if (msg.type === 'result') {
            result = msg.result
          } else if (msg.type === 'error') {
            throw new Error(msg.error || 'Turn failed')
          }
        }
      }
    }
    if (!result) {
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
      result = data
    }
    const idx = S.thread.indexOf(thinking)
    if (idx >= 0) S.thread.splice(idx, 1)
    applyResult(result)
  } catch (err) {
    const idx = S.thread.indexOf(thinking)
    if (idx >= 0) S.thread.splice(idx, 1)
    pushTurn({ t: 'error', title: 'Something went wrong', body: err.message })
    setVoice('idle')
  } finally {
    S.busy = false
    await refreshDesk()
    renderAll()
    if (!S.speakingTurnId && S.voice !== 'speaking') settleVoice()
    pollForeman()
  }
}

// ---------- proactive foreman ----------
async function pollForeman() {
  if (!S.sessionId || S.busy || S.foreman) return
  if (S.state?.pendingConfirmation || S.state?.foremanOffer) return
  if (!S.offersOpen) return
  try {
    const pending = await api(`/api/foreman/pending?sessionId=${encodeURIComponent(S.sessionId)}`)
    if (!pending?.pending || S.busy || S.foreman || S.state?.pendingConfirmation || S.state?.foremanOffer) return
    const claimed = await api('/api/foreman/claim', { sessionId: S.sessionId })
    if (claimed?.offer) {
      S.foreman = claimed
      if (claimed.offer.speak && S.speakOn) speakGreeting(claimed.offer.speak)
      renderAll()
    }
  } catch {
    /* the foreman poll is best effort */
  }
}

function answerForeman(kind) {
  const offer = S.foreman?.offer
  if (offer) {
    S.pastOffers.unshift({
      title: offer.title || 'Offer',
      outcome: kind === 'yes' ? 'Accepted' : kind === 'no' ? 'Declined' : 'Snoozed for an hour',
      when: clock(),
    })
  }
  S.foreman = null
  renderAll()
  const text = kind === 'yes' ? 'Yes' : kind === 'no' ? 'No' : 'Snooze it for an hour'
  sendTurn(text, { modality: 'card', via: 'click' })
}

/** Speak a short line through the speech service's preview TTS; best effort. */
async function speakGreeting(text) {
  if (!text || !S.speakOn) return
  try {
    const res = await fetch('/api/settings/voice/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) })
    if (!res.ok) return
    const url = URL.createObjectURL(await res.blob())
    try {
      await new Promise((resolve) => {
        const audio = new Audio(url)
        audio.onended = resolve
        audio.onerror = resolve
        audio.play().catch(resolve)
        setTimeout(resolve, 15000)
      })
    } finally {
      URL.revokeObjectURL(url)
    }
  } catch {
    /* speech service unavailable — text only */
  }
}

// ---------- voice client ----------
function handleVoiceEvent(msg) {
  switch (msg.type) {
    case 'ready':
      S.voiceConnected = true
      setVoice('listening')
      break
    case 'transcript':
      if (msg.text && msg.final) {
        pushTurn({ t: 'user', text: msg.text, via: 'voice' })
        setVoice('thinking', '')
        renderThread()
      } else if (msg.text) {
        setVoice('listening', msg.text)
      }
      break
    case 'assistant': {
      const result = msg.result || msg
      applyResult(result)
      refreshDesk().then(() => renderAll())
      break
    }
    case 'speaking':
      if (S.voiceConnected) setVoice(msg.active ? 'speaking' : 'listening')
      break
    case 'interrupt':
      S.voiceClient?.stopPlayback()
      bargeIn()
      break
    case 'tts_error':
    case 'error':
      toast(msg.message || 'Voice error')
      break
    case 'voice_disconnected':
      S.voiceConnected = false
      setVoice('idle')
      break
    default:
      break
  }
}

async function startVoice() {
  if (!S.sessionId) return toast('Start a session first')
  if (S.voiceConnected || S.voiceClient?.isConnected) return
  if (!navigator.mediaDevices?.getUserMedia) return toast('This browser does not expose microphone capture (needs https or localhost)')
  setVoice('thinking', 'Connecting voice…')
  try {
    S.voiceClient = new VoiceClient({ onEvent: handleVoiceEvent })
    S.voiceClient.muted = !S.speakOn
    await S.voiceClient.connect(S.sessionId, { voiceUrl: S.cfg?.voiceUrl || null })
    S.voiceConnected = true
    S.voiceMode = true
    setVoice('listening')
  } catch (err) {
    S.voiceConnected = false
    S.voiceClient = null
    setVoice('idle')
    toast(err.message || 'Could not start voice', 6000)
  }
}

function stopVoice() {
  S.voiceClient?.disconnect()
  S.voiceClient = null
  S.voiceConnected = false
  setVoice('idle')
}

function micToggle() {
  if (S.voiceConnected || S.voiceClient?.isConnected) stopVoice()
  else startVoice()
}

// ---------- render: helpers ----------
const clock = () => new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).toLowerCase()
const connections = () => {
  const c = S.desk?.connections || { codeplans: S.cfg?.needsSetup ? 'missing' : 'ok', agent: false, voice: false }
  return { ...c, codeplans: S.connDown ? 'down' : c.codeplans }
}
const queueRows = () => S.desk?.queue?.rows || []
const SECTION_ORDER_ALL = ['blocking', 'look_again', 'catch_up', 'requested', 'unrequested', 'optional']
// Counts come from the rows so a blocking row the user cannot decide counts as
// "Waiting on your comment", not "Needs your decision".
const queueSections = () => {
  const rows = queueRows()
  if (rows.length) {
    const map = new Map()
    for (const r of rows) {
      const label = r.sectionLabel || KIND_FALLBACK[r.section] || String(r.section || '').replace(/_/g, ' ')
      const key = `${r.section}|${label}`
      const cur = map.get(key) || { section: r.section, label, count: 0, order: SECTION_ORDER_ALL.indexOf(r.section) }
      cur.count++
      map.set(key, cur)
    }
    return [...map.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
  }
  if (S.desk?.queue?.sections?.length) return S.desk.queue.sections
  const counts = {}
  for (const r of rows) counts[r.section] = (counts[r.section] || 0) + 1
  return Object.entries(counts).map(([section, count]) => ({ section, label: KIND_FALLBACK[section] || section, count }))
}
const pausedWalk = () => S.state?.pausedWalkthrough || null
const pausedRitual = () => S.state?.pausedRitual || null
const offersEnabled = () => S.cfg?.foreman?.enabled === true
const ritualActive = () => Boolean(S.state?.ritual && !S.state.ritual.completed)
const onHome = () => S.view === 'home'
const onProduct = () => S.view === 'product'
const onConversation = () => S.view === 'conversation'
// The product crumb follows the registry item on screen, else the active product.
const activeProductName = () => S.state?.focus?.productName || S.state?.product?.name || null
/** Everything paused right now (the review pass and/or another ritual). */
function pausedItems() {
  const out = []
  const pw = pausedWalk()
  if (pw) {
    const where = `item ${Number(pw.cursor) + 1} of ${Number(pw.total) || 1}`
    out.push({ kind: 'walk', title: 'Review pass', line: `Review pass paused · ${where}`, row: `Resume review pass · ${where}`, resume: 'Resume review pass' })
  }
  const pr = pausedRitual()
  if (pr) {
    const where = `step ${Number(pr.step) || 1} of ${Number(pr.total) || 1}`
    out.push({ kind: 'ritual', title: pr.title, line: `${pr.title} paused · ${where}`, row: `Resume ${pr.title} · ${where}`, resume: `Resume ${pr.title}` })
  }
  return out
}
/** "Next" in the Now panel: at most two rituals that fit what is on screen. */
function nextRituals() {
  const r = S.state?.ritual
  if (!r) return []
  const byId = (id) => (S.cfg?.rituals || []).find((x) => x.id === id)
  const pick = (ids) => ids.map(byId).filter(Boolean)
  if (r.id === 'queue-walkthrough' && !r.completed) return pick(['plan-a-feature', 'record-a-design-note'])
  if (r.id === 'plan-a-feature') return r.completed ? pick(['review-what-the-harness-did']) : pick(['hand-off-to-harness'])
  if (r.id === 'hand-off-to-harness' && r.completed) return pick(['review-what-the-harness-did'])
  return []
}
const CHIP_MAX = 40
const sessionCost = () => S.thread.reduce((sum, t) => sum + (Number(t.costUsd) || 0), 0)
const focusRow = () => {
  const f = S.state?.focus
  if (!f) return null
  return queueRows().find((r) => r.title === f.title) || null
}
const focusRunning = () => Boolean(S.state?.focus?.running || focusRow()?.running)
const walkActive = () => Boolean(S.state?.ritual && S.state.ritual.id === 'queue-walkthrough' && !S.state.ritual.completed)
const walkPresent = () => Boolean(S.state?.ritual && S.state.ritual.id === 'queue-walkthrough' && S.state.walkthrough)
const lastCalvinTurn = () => [...S.thread].reverse().find((t) => t.t === 'calvin') || null

function formatDay(iso) {
  if (!iso) return 'earlier'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return 'earlier'
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return 'Today'
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** Provenance text: "from …" is always lowercase, e.g. "from a conversation about cost". */
function memorySource(fact) {
  const ref = String(fact?.sourceRef || '').trim()
  const kindLabel = { turn: 'a conversation', ritual: 'a ritual run', decision: 'a decision' }[fact?.sourceKind] || 'a conversation'
  const looksLikeId = /^[0-9a-f]{8,}(?:-[0-9a-f-]+)?$/i.test(ref) || /^[a-z0-9]{16,}$/i.test(ref)
  if (ref && ref !== 'settings' && !looksLikeId && ref.length <= 60) return ref
  return kindLabel
}
function memoryProvenance(fact) {
  return `Learned ${formatDay(fact.validFrom)} · from ${memorySource(fact)}`
}

const MODEL_LABELS = {
  'mlx-community/Qwen2.5-3B-Instruct-4bit': 'Qwen2.5 3B Instruct',
  'mlx-community/Qwen2.5-7B-Instruct-4bit': 'Qwen2.5 7B Instruct',
  'mlx-community/gemma-2-9b-it-4bit': 'Gemma 2 9B Instruct',
  'mlx-community/gemma-4-12B-it-OptiQ-4bit': 'Gemma 4 12B',
  'mlx-community/gemma-4-e2b-it-4bit': 'Gemma 4 E2B',
  'accounts/fireworks/models/deepseek-v4p1-flash-1214': 'DeepSeek V4.1 Flash 1214',
  'accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast': 'DeepSeek V4.1 Flash 1017 — Ultra-fast',
  'accounts/fireworks/models/glm-5p3-flash': 'GLM 5.3 Flash',
  'accounts/fireworks/models/kimi-k3p1-pro': 'Kimi K3.1 Pro',
  'accounts/fireworks/models/glm-5p3': 'GLM 5.3',
  'accounts/fireworks/models/kimi-k3': 'Kimi K3',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-haiku-5-5': 'Claude Haiku 5.5',
  'gpt-5.2': 'GPT-5.2',
  'gpt-5-mini': 'GPT-5 mini',
  auto: 'Nexus Auto',
  'deepseek-v4p1-flash-1214-ultrafast': 'DeepSeek V4.1 Flash 1214 — Ultra-fast',
  'deepseek-v4p1-flash-1017-ultrafast': 'DeepSeek V4.1 Flash 1017 — Ultra-fast',
  'glm-5p3-flash': 'GLM 5.3 Flash',
  'kimi-k3p1-pro': 'Kimi K3.1 Pro',
  'glm-5p3': 'GLM 5.3',
  'deepseek-v4p1-flash-1214': 'DeepSeek V4.1 Flash 1214',
}
/** Friendly label for a model id (preset name when known, else a cleaned slug). */
function friendlyModel(id) {
  const raw = String(id || '').trim()
  if (!raw) return ''
  if (MODEL_LABELS[raw]) return MODEL_LABELS[raw]
  const full = `accounts/fireworks/models/${raw}`
  if (MODEL_LABELS[full]) return MODEL_LABELS[full]
  const slug = raw.split('/').pop() || raw
  if (MODEL_LABELS[slug]) return MODEL_LABELS[slug]
  return slug.replace(/[-_]+/g, ' ').replace(/\b(\d+)b\b/gi, '$1B').replace(/\b\w/g, (c) => c.toUpperCase()).trim()
}
/**
 * One cost format everywhere (top chip, session line, per-reply label):
 * "<$0.001" while above 0 and under a tenth of a cent, 3 decimals under
 * $0.10, and 2 decimals above. Zero or no cost reads "free".
 */
function formatCost(usd) {
  const n = Number(usd)
  if (!Number.isFinite(n) || n <= 0) return 'free'
  if (n < 0.001) return '<$0.001'
  if (n < 0.1) return `$${n.toFixed(3)}`
  return `$${n.toFixed(2)}`
}
function modelWhere(inf) {
  if (!inf) return ''
  if (inf.provider === 'anthropic') return 'Anthropic'
  if (inf.provider === 'openai') return 'OpenAI'
  if (inf.provider === 'fireworks' || inf.provider === 'nexus') return 'Fireworks'
  return inf.locality === 'cloud' ? inf.label || 'Cloud' : 'on this Mac'
}
function modelDisplay() {
  const inf = S.cfg?.inference
  if (!inf) return { chip: 'Model', name: 'Model', where: '', tier: '', off: true, inf: null }
  if (!inf.enabled) return { chip: 'Model off · keyword mode', name: 'Model off', where: 'keyword mode', tier: 'off', off: true, inf }
  // The chip reflects the model that answered the last reply (under Fireworks
  // auto the serving model can change per reply), else the configured model.
  const last = lastCalvinTurn()?.model || null
  const label = friendlyModel(last || inf.model) || inf.modelLabel || 'Model'
  const where = modelWhere(inf)
  const tier = inf.tier === 'model-led' ? 'model-led' : 'routed'
  return { chip: `${label} · ${where}`, name: label, where, tier, off: false, inf, last }
}

// ---------- render: top bar ----------
function renderTop() {
  const el = $('top')
  if (!el) return
  const c = connections()
  const m = modelDisplay()
  const nOff = (S.foreman ? 1 : 0) + (S.state?.pendingConfirmation ? 1 : 0)
  // Breadcrumb: Calvin / <Product> / <Item>. The product always comes from the
  // registry item on screen; a local project is never a level.
  const product = activeProductName()
  const focus = S.state?.focus?.title || null
  const otherProducts = (S.products || []).map((p) => p.name).filter((n) => n && n !== product)
  const inf = S.cfg?.inference || null
  const turns = S.thread.filter((t) => t.t === 'calvin').length
  const lastTurn = lastCalvinTurn()
  const openModels = S.modelOpen
  const spent = sessionCost()
  // No cost is shown until the first priced reply.
  const spentText = spent > 0 ? formatCost(spent) : ''
  const models = S.models.length ? S.models : inf?.model ? [inf.model] : []
  const autoDesc = inf?.enabled
    ? `Quick questions run on ${inf.locality === 'local' ? `${m.name} on this Mac` : 'the configured model'}. Planning, reviews and memory run on ${m.name} through ${inf.label || 'the configured provider'}${inf.locality === 'cloud' ? ' (open model, leaves this Mac)' : ''}.`
    : 'Model off — Calvin answers from built-in replies only. Open Settings to turn on a model.'
  el.innerHTML = `
    <button class="brand" data-act="home" aria-label="Calvin — home"><span class="bdot ${S.voice === 'waiting' ? 'ask' : S.voice !== 'idle' ? 'live' : ''}" aria-hidden="true"></span>Calvin</button>
    <nav class="crumbs" aria-label="Where you are">
      ${product ? `<span class="crumb-prod"><button class="prod crumb-product" data-act="product" data-v="${esc(product)}" aria-label="Open the ${esc(product)} page">${esc(product)}</button><button class="sw" data-act="productMenu" aria-label="Switch product" aria-haspopup="menu" aria-expanded="${S.productMenuOpen}">▾</button>${S.productMenuOpen ? `<div class="pop crumb-pop" role="menu" aria-label="Products">${otherProducts.length ? otherProducts.map((n) => `<button class="opt" role="menuitem" data-act="product" data-v="${esc(n)}"><span><b>${esc(n)}</b></span></button>`).join('') : '<span class="muted">No other products yet</span>'}</div>` : ''}</span>` : ''}
      ${focus && onConversation() ? `<span>/</span><button class="crumb-item" data-act="sugg" data-v="Tell me about ${esc(focus)}" aria-label="Open ${esc(focus)}">${esc(focus)}</button>` : ''}
    </nav>
    <div class="spacer"></div>
    <button class="tbtn conn" data-act="panel" data-v="context" aria-label="Connections: Registry · CodePlans ${esc(c.codeplans)}, Claude Code ${c.agent ? 'ready' : 'not found'}, voice ${c.voice ? 'ready' : 'not running'}">
      <span class="dot ${c.codeplans === 'down' ? 'down' : c.codeplans === 'missing' ? 'missing' : ''}"></span>
      <span class="lbl">${c.codeplans === 'down' ? 'Registry · CodePlans down' : c.codeplans === 'missing' ? 'Registry · CodePlans not connected' : 'Registry · CodePlans'}</span>
      <span class="dot ${c.agent ? '' : 'missing'}"></span><span class="lbl">Claude Code</span>
    </button>
    <div class="mwrap">
      <button class="tbtn model" data-act="model" aria-expanded="${openModels}" aria-haspopup="dialog" aria-label="Model answering: ${esc(m.chip)}${spentText ? `. Session cost ${esc(spentText)}` : ''}">
        <span>${esc(m.chip)}</span>${spentText ? `<span class="cost">${esc(spentText)}</span>` : ''}
      </button>
      ${openModels ? `<div class="pop" role="dialog" aria-label="Who answers">
        <span class="eyebrow">Who answers</span>
        <button class="opt" role="radio" aria-checked="true" data-act="autoModel"><span class="radio"></span><span><b>Auto (recommended)</b><span class="d">${esc(autoDesc)}</span></span></button>
        ${models.map((id) => {
          const name = friendlyModel(id)
          const checked = id === inf?.model
          const desc = `${inf?.label || 'Model'} · ${inf?.locality === 'cloud' ? 'cloud (leaves this Mac)' : 'on this Mac'} · ${inf?.tier === 'model-led' ? 'model-led' : 'routed'}`
          return `<button class="opt" role="radio" aria-checked="${checked}" data-act="pickModel" data-v="${esc(id)}"><span class="radio"></span><span><b>${esc(name)}</b><span class="d">${esc(desc)}</span></span></button>`
        }).join('')}
        <div class="usage">This session: ${turns} repl${turns === 1 ? 'y' : 'ies'}${spentText ? ` · ${esc(spentText)}` : ''}${lastTurn?.model ? ` · last reply by ${esc(friendlyModel(lastTurn.model))}` : ''}. ${inf?.enabled ? 'Pick a model to change who answers.' : 'Open Settings to configure a model.'}</div>
      </div>` : ''}
    </div>
    ${offersEnabled() ? `<button class="tbtn" data-act="openPanel" data-v="offers" aria-label="Offers, ${nOff} open">${ICON.bell}<span class="lbl">Offers</span>${nOff ? `<span class="count">${nOff}</span>` : ''}</button>` : ''}
    <button class="tbtn" data-act="palette" aria-label="Search rituals, products and history (⌘K)">${ICON.search}<kbd style="margin:0">⌘K</kbd></button>
    <button class="tbtn" data-act="settings" aria-label="Settings">Settings</button>`
}

// ---------- render: desk ----------
function renderDesk() {
  const el = $('desk')
  if (!el) return
  if (S.setupNeeded || !S.sessionId) {
    el.innerHTML = `
      <div class="dsec"><div class="dsec-h"><span class="eyebrow">Waiting on you</span></div><p class="empty">Nothing yet. Once your spec registry is connected, anything that needs your decision shows up here.</p></div>
      <div class="dsec"><div class="dsec-h"><span class="eyebrow">Running</span></div><p class="empty">No coding sessions. When Calvin hands work to Claude Code, you can follow it here.</p></div>
      <div class="dsec"><div class="dsec-h"><span class="eyebrow">To review</span></div><p class="empty">Nothing yet.</p></div>
      <div class="dsec"><div class="dsec-h"><span class="eyebrow">Recorded today</span></div><p class="empty">Nothing recorded.</p></div>
      ${offersEnabled() ? `<div class="dfoot"><span>Offers ${S.offersOpen ? 'on' : 'off'}</span><button class="switch" role="switch" aria-checked="${S.offersOpen}" aria-label="Proactive offers" data-act="toggleOffers"></button></div>` : ''}`
    return
  }
  const c = connections()
  const w = []
  const pend = S.state?.pendingConfirmation
  if (pend) w.push(`<button class="ditem ask" data-act="focusGate"><span class="k">Needs your yes</span><span class="t">${esc(pend.title || 'Confirm')}</span><span class="s">${esc(String(pend.decision || '').replace(/_/g, ' '))}</span></button>`)
  if (S.foreman?.offer) w.push(`<button class="ditem ask" data-act="openPanel" data-v="offers"><span class="k">Offer</span><span class="t">${esc(S.foreman.offer.title || 'Calvin')}</span><span class="s">${esc(S.foreman.offer.question || '')}</span></button>`)
  // Same rule as the review card: never say "Needs your decision" for a row
  // the user can only comment on.
  for (const row of queueRows().filter((r) => r.section === 'blocking')) {
    const canDecide = row.canDecide !== false
    const label = row.sectionLabel || (canDecide ? 'Needs your decision' : 'Waiting on your comment')
    w.push(`<button class="ditem ${canDecide ? 'ask' : ''}" data-act="ritual" data-v="queue-walkthrough"><span class="k">${esc(label)}</span><span class="t">${esc(row.title)}</span><span class="s">${esc(row.line || '')}</span></button>`)
  }
  const sessions = S.desk?.sessions || []
  const runningCount = sessions.filter((s) => s.status === 'running').length
  const sections = queueSections()
  const openCount = sections.reduce((n, s) => n + (Number(s.count) || 0), 0)
  const records = S.desk?.records || []
  const activeWalk = walkActive()
  el.innerHTML = `
    ${c.codeplans === 'down' ? '<div class="dsec"><p class="empty" style="color:var(--err)">Couldn’t refresh the review list · CodePlans is not answering</p></div>' : ''}
    <div class="dsec"><div class="dsec-h"><span class="eyebrow">Waiting on you</span><span class="n ${w.length ? 'ask' : ''}">${w.length}</span></div>${w.join('') || '<p class="empty">Nothing needs you right now.</p>'}</div>
    <div class="dsec"><div class="dsec-h"><span class="eyebrow">Running</span><span class="n">${runningCount}</span></div>
      ${sessions.length ? sessions.map((s) => {
        const label = s.status === 'running' ? 'Claude Code · running' : s.status === 'finished' ? 'Claude Code · finished, needs a look' : s.status === 'error' ? 'Claude Code · error' : 'Claude Code · idle'
        const finished = s.status === 'finished'
        const click = finished ? 'Start the what-claude-code-built ritual' : "What's Claude Code doing?"
        const pct = s.total > 0 ? Math.min(100, Math.round((s.done / s.total) * 100)) : 0
        return `<button class="ditem" ${finished ? 'data-act="ritual" data-v="review-what-the-harness-did"' : `data-act="sugg" data-v="${esc(click)}"`}><span class="k">${label}</span><span class="t">${esc(s.title)}</span><span class="s">${s.total > 0 ? `${s.done} of ${s.total} tasks` : esc(s.lastMessage || 'No tasks reported yet')}</span>${s.total > 0 ? `<span class="bar" aria-hidden="true"><i style="width:${pct}%"></i></span>` : ''}</button>`
      }).join('') : '<p class="empty">Nothing running.</p>'}</div>
    <div class="dsec"><div class="dsec-h"><span class="eyebrow">To review</span><span class="n">${openCount}</span></div>
      ${sections.filter((s) => SECTION_ORDER.includes(s.section)).map((s) => {
        return `<div class="qrow ${s.section === 'blocking' && String(s.label || '').toLowerCase() === 'needs your decision' ? 'blk' : ''}"><span>${esc(s.label || KIND_FALLBACK[s.section] || s.section)}</span><b>${Number(s.count) || 0}</b></div>`
      }).join('')}
      ${openCount && !activeWalk ? '<button class="btn full" data-act="ritual" data-v="queue-walkthrough" style="margin-top:4px">Start a pass</button>' : ''}
      ${activeWalk ? '<p class="empty">Pass in progress</p>' : ''}${!openCount ? '<p class="empty">All clear.</p>' : ''}</div>
    <div class="dsec"><div class="dsec-h"><span class="eyebrow">Recorded today</span><span class="n">${records.length}</span></div>
      ${records.length ? records.map((r) => `<div class="rec">${ICON.check}<span><span class="rk">${esc(r.kind)} · </span>${esc(r.title)}</span></div>`).join('') : '<p class="empty">Nothing recorded yet today.</p>'}</div>
    ${offersEnabled() ? `<div class="dfoot"><span>Offers ${S.offersOpen ? 'on' : 'off'}</span><button class="switch" role="switch" aria-checked="${S.offersOpen}" aria-label="Proactive offers" data-act="toggleOffers"></button></div>` : ''}`
}

// ---------- render: stage ----------
function passItemState(w, index) {
  const hit = (w.results || []).find((r) => r.index === index)
  if (hit) {
    if (hit.outcome === 'deferred') return 'Tomorrow'
    if (hit.outcome === 'skipped') return 'Skipped'
    if (hit.outcome === 'commented' || hit.detail === 'comment') return 'Commented'
    if (hit.outcome === 'decided' && hit.detail === 'changes requested') return 'Changes asked'
    return 'Approved'
  }
  if (w.phase !== 'closed' && index === Number(w.cursor || 0)) return 'Now'
  return 'Waiting'
}

function passHeader(w) {
  const total = Number(w.total) || (w.agenda || []).length || 0
  const handled = Number(w.outcomes) || (w.results || []).length || 0
  if (w.phase === 'closed' || w.completed) return `Review pass · Complete · ${handled} of ${total} handled`
  const cursor = Math.min(Number(w.cursor) || 0, Math.max(total - 1, 0))
  const min = Number(w.remainingMin)
  const left = Number.isFinite(min) && min > 0 ? ` · about ${min} min left` : ''
  return `Review pass · Item ${cursor + 1} of ${Math.max(total, 1)}${left}`
}

function passSegments(w) {
  const agenda = Array.isArray(w.agenda) ? w.agenda : []
  // A spec and a plan can share a title: show the kind so the strip never
  // shows the same name twice ("Offline conflict resolution (spec)" / "(plan)").
  const segTitle = (it) => {
    const kind = it?.subjectType === 'code_plan' ? 'plan' : it?.subjectType === 'spec' ? 'spec' : ''
    return `${it?.title || ''}${kind ? ` (${kind})` : ''}`
  }
  return `<ol class="segs" aria-label="Review progress">${agenda.map((it, i) => {
    const st = passItemState(w, i)
    const cls = st === 'Now' ? 'now' : st === 'Waiting' ? '' : 'out'
    return `<li class="${cls}" data-state="${esc(st)}"><span class="seg"></span><span class="l">${esc(segTitle(it))}</span><span class="s">${esc(st)}</span></li>`
  }).join('')}</ol>`
}

function sessionsForProduct(s, p, rows) {
  const words = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 3)
  const hay = new Set([...rows.map((r) => r.title), ...((p?.specs) || []).map((x) => x.title), ...((p?.plans) || []).map((x) => x.title)].flatMap(words))
  return words(`${s.title || ''} ${s.task || ''} ${s.lastMessage || ''}`).some((w) => hay.has(w))
}

function renderHome() {
  const el = $('stage')
  if (!el) return
  const paused = pausedItems()
  const prods = (S.products || []).map((p) => p.name).filter(Boolean)
  const digest = S.digestCard ? cardHTML(S.digestCard, null) : ''
  el.innerHTML = `<div class="home">
    <div class="home-in">
      ${digest}
      ${paused.length ? `<section class="home-paused" aria-label="Paused"><span class="eyebrow">Paused</span><ul>${paused.map((it) => `<li><span class="t">${esc(it.row)}</span><button class="btn" data-act="sugg" data-v="${esc(it.resume)}">Resume</button></li>`).join('')}</ul></section>` : ''}
      <div class="home-start" role="group" aria-label="Start">
        <button class="btn solid" data-act="ritual" data-v="queue-walkthrough">Review pass</button>
        <button class="btn" data-act="ritual" data-v="plan-a-feature">Build a feature</button>
        <button class="btn" data-act="ritual" data-v="morning-triage">Morning check-in</button>
        <button class="link more-rituals" data-act="palette">More rituals</button>
      </div>
      ${prods.length ? `<div class="home-products" aria-label="Products"><span class="eyebrow">Products</span>${prods.map((n) => `<button class="chip" data-act="product" data-v="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : ''}
    </div>
  </div>`
}

function renderProduct() {
  const el = $('stage')
  if (!el) return
  const name = S.productView
  const p = (S.products || []).find((x) => x.name === name) || null
  const rows = queueRows().filter((r) => String(r.product || '').toLowerCase() === String(name || '').toLowerCase())
  const sessions = (S.desk?.sessions || []).filter((s) => sessionsForProduct(s, p, rows))
  const specs = p?.specs || []
  const plans = p?.plans || []
  el.innerHTML = `<div class="home product-page">
    <div class="home-in">
      <div class="product-h"><h2>${esc(name || 'Product')}</h2>${p?.description ? `<span class="muted">${esc(p.description)}</span>` : ''}</div>
      <div class="home-start" role="group" aria-label="Start in ${esc(name || '')}">
        <button class="btn solid" data-act="ritual" data-v="queue-walkthrough" data-product="${esc(name)}">Review pass</button>
        <button class="btn" data-act="ritual" data-v="plan-a-feature" data-product="${esc(name)}">Build a feature</button>
      </div>
      <section class="home-sec" aria-label="Waiting on you in ${esc(name || '')}"><span class="eyebrow">Waiting on you</span>
        ${rows.length ? `<ul class="rows">${rows.map((r) => `<li><button class="rowbtn" data-act="sugg" data-v="Tell me about ${esc(r.title)}"><span class="tag ${r.section === 'blocking' ? 'ask' : ''}">${esc(r.sectionLabel || '')}</span><span class="rt">${esc(r.title)}<br><span class="muted">${esc(r.line || '')}</span></span></button></li>`).join('')}</ul>` : `<p class="empty">Nothing waiting on you in ${esc(name || 'this product')}.</p>`}
      </section>
      <section class="home-sec" aria-label="Running in ${esc(name || '')}"><span class="eyebrow">Running</span>
        ${sessions.length ? sessions.map((s) => `<div class="rec"><span class="rk">${esc(s.status)}</span><span>${esc(s.title)}</span></div>`).join('') : '<p class="empty">Nothing running.</p>'}
      </section>
      <div class="cols">
        <section class="home-sec" aria-label="Recent specs"><span class="eyebrow">Recent specs</span>${specs.length ? `<ul class="slist">${specs.map((x) => `<li><b>${esc(x.title)}</b><span class="sz">${x.version != null ? `v${esc(x.version)}` : ''}${x.status ? ` · ${esc(String(x.status).replace(/_/g, ' '))}` : ''}</span></li>`).join('')}</ul>` : '<p class="empty">No specs yet.</p>'}</section>
        <section class="home-sec" aria-label="Recent code plans"><span class="eyebrow">Recent code plans</span>${plans.length ? `<ul class="slist">${plans.map((x) => `<li><b>${esc(x.title)}</b><span class="sz">${x.status ? esc(String(x.status).replace(/_/g, ' ')) : ''}${x.revision != null ? ` · rev ${esc(x.revision)}` : ''}</span></li>`).join('')}</ul>` : '<p class="empty">No code plans yet.</p>'}</section>
      </div>
      ${p?.id ? `<section class="home-sec" aria-label="Repository folder"><span class="eyebrow">Repository folder <span class="muted">(optional, this Mac only)</span></span><div class="keys"><input id="productFolder" type="text" autocomplete="off" placeholder="/Users/you/code/${esc(String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-'))}" aria-label="Repository folder for ${esc(name || '')}" value="${esc(p.folder || '')}" /><button class="btn" data-act="productFolderSave" data-v="${esc(p.id)}">Save folder</button></div></section>` : ''}
    </div>
  </div>`
}

function renderStage() {
  const el = $('stage')
  if (!el) return
  if (onHome()) return renderHome()
  if (onProduct()) return renderProduct()
  let h = ''
  const c = connections()
  if (c.codeplans === 'down') {
    h += `<div class="banner err" role="alert">${ICON.alert}<div><b>CodePlans isn’t answering.</b><span class="muted">Calvin can still talk, but can’t see what’s waiting for you or save anything until it’s back.</span></div><button class="btn" data-act="refresh">Try again</button><button class="btn ghost" data-act="openPanel" data-v="context">Check connections</button></div>`
  }
  const offer = S.foreman?.offer
  if (offer && offersEnabled()) {
    h += `<div class="banner offer" role="status"><span class="badge ask">Offer</span><div><b>${esc(offer.title || 'Calvin')}</b><span class="muted">${esc(offer.body || offer.question || '')}</span></div><button class="btn yes" data-act="foreman" data-v="yes">Yes</button><button class="btn ghost" data-act="foreman" data-v="no">Not now</button><button class="btn ghost" data-act="foreman" data-v="snooze">Snooze 1h</button></div>`
  }
  const ritual = S.state?.ritual
  const w = S.state?.walkthrough
  // At most one slim line above the active ritual's header when something else
  // is paused: "Review pass paused · item 4 of 12 · Resume" or "2 paused · Resume ▾".
  const paused = pausedItems()
  if (ritualActive() && paused.length) {
    if (paused.length === 1) {
      h += `<div class="paused-line" role="status"><span>${esc(paused[0].line)}</span><button class="btn ghost" data-act="sugg" data-v="${esc(paused[0].resume)}">Resume</button></div>`
    } else {
      h += `<div class="paused-line" role="status"><span>${paused.length} paused</span><button class="btn ghost" data-act="pausedMenu" aria-haspopup="menu" aria-expanded="${S.pausedMenuOpen}">Resume ▾</button>${S.pausedMenuOpen ? `<div class="pop paused-pop" role="menu" aria-label="Paused">${paused.map((it) => `<button class="opt" role="menuitem" data-act="sugg" data-v="${esc(it.resume)}"><span><b>${esc(it.title)}</b><span class="d">${esc(it.line)}</span></span></button>`).join('')}</div>` : ''}</div>`
    }
  }
  if (walkPresent() && w) {
    const total = Number(w.total) || (w.agenda || []).length || 0
    const cursor = Number(w.cursor) || 0
    const completed = w.phase === 'closed' || ritual?.completed
    h += `<div class="walk" aria-label="Review pass">
      <div class="walk-h"><span class="eyebrow">Review pass</span><b>${esc(passHeader({ ...w, completed }))}</b><button class="btn ghost exit" data-act="exitRitual" aria-label="Exit the review pass">Exit</button></div>
      ${passSegments({ ...w, completed })}`
    if (!completed && w.phase === 'item') {
      const f = S.state.focus
      const item = (w.agenda || [])[cursor] || null
      const row = queueRows().find((r) => (f?.title && r.title === f.title) || (item?.subjectId && r.subjectId === item.subjectId)) || null
      // The pinned review item card from the turn that opened this item.
      const card = [...S.thread].reverse().find((t) => t.t === 'calvin' && t.card?.type === 'review_item' && t.card.index === cursor)?.card || null
      const title = card?.title || item?.title || f?.title || row?.title || ''
      const running = Boolean(card?.running || f?.running || item?.running || row?.running)
      const sectionLabel = card?.sectionLabel || item?.sectionLabel || row?.sectionLabel || ''
      const why = card?.why?.length ? card.why : row?.whyPlain?.length ? row.whyPlain : row?.line ? [row.line] : ['Waiting for your review']
      const changed = card?.changed?.length ? card.changed : row?.line ? [row.line] : []
      const subject = card?.subjectLabel || (item?.subjectType === 'code_plan' || row?.subjectType === 'code_plan' ? 'Code plan' : 'Spec')
      const version = card?.version ?? item?.version ?? f?.version ?? row?.version ?? '—'
      const canDecide = card ? card.canDecide : (item?.canDecide ?? true)
      const gate = S.state.pendingConfirmation
      h += `<div class="item">
        <div class="item-h"><span class="sec ${(card?.section || item?.section || row?.section) === 'blocking' ? 'blocking' : ''}">${esc(sectionLabel || 'To review')}</span><h2>${esc(title)}</h2><span class="muted">${esc(subject)} · v${esc(version)}${running ? ' · Claude Code is working on it' : ''}</span></div>
        <div class="item-cols">
          <div><span class="eyebrow">Why it matters</span><ul>${why.slice(0, 5).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
          <div><span class="eyebrow">What changed</span><ul>${(changed.length ? changed : ['Nothing else changed']).slice(0, 8).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>${card?.planSummary ? `<p class="muted">${esc(card.planSummary)}</p>` : ''}</div>
        </div>
        ${running ? '<p class="note">Claude Code is still working on this — finish or stop it first.</p>' : ''}
        ${!canDecide && !gate ? `<p class="note">${esc(card?.notice || 'You can comment on this one but not approve it.')}</p>` : ''}
        ${gate ? `<div class="igate" role="group" aria-label="Draft, not saved anywhere yet"><span class="badge ask">Draft</span><p><span class="muted">Not saved anywhere yet:</span><br>${esc(gate.title || '')} · ${esc(String(gate.decision || '').replace(/_/g, ' '))}</p><button class="btn yes" data-act="sugg" data-v="Yes">Yes, record it<kbd>Y</kbd></button><button class="btn ghost" data-act="sugg" data-v="Cancel">Cancel<kbd>N</kbd></button></div>`
          : canDecide
            ? `<div class="decide" role="group" aria-label="Decide"><button class="btn solid" data-act="review" data-v="approve" ${running ? 'disabled' : ''}>Approve<kbd>A</kbd></button><button class="btn" data-act="review" data-v="changes">Request changes<kbd>R</kbd></button><button class="btn" data-act="review" data-v="comment">Comment<kbd>C</kbd></button><button class="btn" data-act="review" data-v="defer">Tomorrow<kbd>D</kbd></button><button class="btn ghost" data-act="review" data-v="skip">Skip<kbd>S</kbd></button></div>`
            : `<div class="decide" role="group" aria-label="Decide"><button class="btn" data-act="review" data-v="comment">Comment<kbd>C</kbd></button><button class="btn" data-act="review" data-v="defer">Tomorrow<kbd>D</kbd></button><button class="btn ghost" data-act="review" data-v="skip">Skip<kbd>S</kbd></button></div>`}
      </div>`
    } else if (!completed && w.phase === 'between') {
      h += `<div class="item between"><p class="muted">Next up: ${esc((w.agenda || [])[cursor]?.title || 'the next item')}. Say “Next one” or click below.</p></div>`
    }
    h += `</div>`
  } else if (ritual && !ritual.completed) {
    const steps = ritual.steps || []
    const next = steps[ritual.stepIndex + 1]?.title || null
    h += `<div class="loop" aria-label="Ritual progress">
      <div class="loop-h"><span class="eyebrow">${esc(roleLabel(ritual.role) || 'Ritual')}</span><b>${esc(ritual.title)}</b>${next ? `<span class="next">Next: ${esc(next)}</span>` : ''}<button class="btn ghost exit" data-act="exitRitual" aria-label="Exit ${esc(ritual.title)}">Exit</button></div>
      <ol class="stages">${steps.map((s, i) => `<li class="${s.status === 'done' ? 'done' : s.status === 'now' ? 'now' : ''}"><span class="seg"></span><span class="l">${s.status === 'done' ? ICON.check : ''}${esc(s.title)}</span></li>`).join('')}</ol>
    </div>`
  } else if (ritual?.completed) {
    h += `<div class="loop" aria-label="Ritual complete">
      <div class="loop-h"><span class="eyebrow">${esc(roleLabel(ritual.role) || 'Ritual')}</span><b>${esc(ritual.title)}</b><span class="next">Complete</span><button class="btn ghost exit" data-act="exitRitual" aria-label="Exit ${esc(ritual.title)}">Exit</button></div>
    </div>`
  }
  el.innerHTML = h
}

// ---------- render: cards ----------
/** Never show a raw intent id as card chrome. */
function friendlyKind(label) {
  const text = String(label || '').trim()
  if (!text) return ''
  if (/^[a-z0-9_]+$/.test(text) || text.includes('_')) return ''
  return text
}

/**
 * Cards render only for structured content: since-you-last-looked (digest),
 * queue/spec/plan reads, DRAFT / DONE / NOT WRITTEN write cards (confirm),
 * the review item card (pinned in the stage), the memory proposal, ritual and
 * foreman offers. There is no generic echo card.
 */
function cardHTML(card, turn = null) {
  if (!card || !S.cardsOn) return ''
  const kindText = friendlyKind(card.kindLabel)
  const kind = kindText ? `<div class="card-h"><span class="eyebrow">${esc(kindText)}</span>${card.meta && card.type !== 'confirm' ? `<span class="eyebrow">${esc(card.meta)}</span>` : ''}</div>` : ''
  let html = ''
  switch (card.type) {
    case 'digest': {
      const rows = Array.isArray(card.rows) ? card.rows : []
      html = `${kind}<h3>${esc(card.title || 'Since you last looked')}</h3>
        <ul class="rows digest">${rows.map((r) => `<li><button class="rowbtn" data-act="sugg" data-v="${esc(r.section === 'blocking' ? 'Start a review pass' : r.section === 'running' ? "What's Claude Code doing?" : r.section === 'look_again' ? 'What changed since I approved?' : 'What’s been asked of me?')}"><span class="tag ${Number(r.count) ? 'ask' : ''}">${esc(r.label || '')}</span><span class="rt"><b>${Number(r.count) || 0}</b>${r.detail ? ` <span class="muted">${esc(r.detail)}</span>` : ''}</span></button></li>`).join('')}</ul>`
      break
    }
    case 'queue': {
      const rows = Array.isArray(card.rows) ? card.rows : []
      html = `${kind}<h3>${esc(card.title || '')}</h3>
        <ul class="rows">${rows.map((r) => `<li><button class="rowbtn" data-act="sugg" data-v="Tell me about ${esc(r.title || '')}"><span class="tag ${String(r.section || '').toLowerCase() === 'blocking' ? 'ask' : ''}">${esc(r.sectionLabel || '')}</span><span class="rt">${esc(r.title || '')}${(r.line || r.why) ? `<br><span class="muted">${esc(r.line || r.why)}</span>` : ''}</span></button></li>`).join('')}</ul>`
      break
    }
    case 'spec':
    case 'reply':
      html = `${kind}<h3>${esc(card.title || '')}</h3>${card.meta ? `<div class="meta">${esc(card.meta)}</div>` : ''}<div class="prose">${esc(card.body || '')}</div>`
      break
    case 'plan': {
      const tasks = Array.isArray(card.tasks) ? card.tasks : []
      const statusLabel = { done: 'Done', in_progress: 'In progress', not_started: 'Not started' }
      html = `${kind}<h3>${esc(card.title || '')}</h3>${card.meta ? `<div class="meta">${esc(card.meta)}</div>` : ''}${card.summary ? `<div class="prose">${esc(card.summary)}</div>` : ''}
        <ol class="outline tasks">${tasks.map((t) => `<li class="${t.status === 'done' ? 'done' : t.status === 'in_progress' ? 'cur' : ''}"><span>${esc(t.title)}</span><span class="d ${t.status === 'done' ? 'add' : t.status === 'in_progress' ? 'chg' : ''}">${esc(statusLabel[t.status] || String(t.status || '').replace(/_/g, ' '))}</span></li>`).join('')}</ol>`
      break
    }
    case 'section': {
      const sentences = String(card.text || '').replace(/^#{1,6}\s+.*$/gm, '').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).filter(Boolean)
      html = `${kind}<h3>${esc(card.title || '')}</h3><div class="meta">${esc(card.meta || '')}</div>
        <div class="prose">${sentences.map((s) => esc(s)).join(' ')}</div>
        ${(card.outline || []).length ? `<ul class="outline">${card.outline.map((s, i) => `<li class="${s.current ? 'cur' : ''}"><span>${i + 1}. ${esc(s.heading)}</span><span class="d">${s.comments ? `${s.comments} open` : s.current ? 'reading' : ''}</span></li>`).join('')}</ul>` : ''}`
      break
    }
    case 'diff': {
      const cls = { added: 'add', changed: 'chg', removed: 'rem' }
      html = `${kind}<h3>${esc(card.title || '')}</h3><div class="meta">${esc(card.meta || '')}</div>
        <ul class="outline">${(card.sections || []).map((s) => `<li><span>${esc(s.heading)}</span><span class="d ${cls[s.change] || ''}">${esc(s.change)}${s.linesAdded || s.linesRemoved ? ` +${s.linesAdded || 0} −${s.linesRemoved || 0}` : ''}</span></li>`).join('')}</ul>`
      break
    }
    case 'ritual': {
      const choices = card.choices || []
      html = `${kind}<h3>${esc(card.title || '')}</h3>
        ${choices.length ? `<div class="choices">${choices.map((c) => `<button data-act="sugg" data-v="${esc(c.utterance || c.label)}">${esc(c.label || c.utterance)}</button>`).join('')}</div>` : ''}
        <ul class="outline">${(card.steps || []).map((s, i) => `<li class="${s.status === 'now' ? 'cur' : ''}"><span>${i + 1}. ${esc(s.title)}</span><span class="d${s.status === 'done' ? ' add' : s.status === 'now' ? ' chg' : ''}">${s.status === 'done' ? 'done' : s.status === 'now' ? 'now' : ''}</span></li>`).join('')}</ul>`
      break
    }
    case 'foreman':
      html = `${kind}<h3>${esc(card.title || 'Calvin')}</h3>${card.body ? `<div class="prose">${esc(card.body)}</div>` : ''}${card.question ? `<div class="meta">${esc(card.question)}</div>` : ''}
        <div class="gate-actions"><button class="btn yes" data-act="sugg" data-v="Yes">Yes</button><button class="btn" data-act="sugg" data-v="No">No</button><button class="btn ghost" data-act="sugg" data-v="Snooze it for an hour">Snooze 1h</button></div>`
      break
    case 'confirm': {
      const decisionLabel = String(card.decision || '').replace(/_/g, ' ')
      const pending = turn ? turn.gateStatus === 'pending' : Boolean(S.state?.pendingConfirmation)
      const declined = turn ? turn.gateStatus === 'declined' : false
      // During a review pass the item card shows the inline DRAFT gate; never
      // show a second DRAFT confirmation in the thread at the same time.
      const inlineGateShown = Boolean(S.state?.pendingConfirmation && S.state?.ritual?.id === 'queue-walkthrough' && !S.state.ritual.completed && S.state?.walkthrough?.phase === 'item')
      if (pending && inlineGateShown) return ''
      const badge = pending ? 'Draft' : declined ? 'Not written' : 'Done'
      const badgeCls = pending ? 'ask' : declined ? 'err' : ''
      const items = Array.isArray(card.items) ? card.items : []
      const actions = Array.isArray(card.actions) && card.actions.length ? card.actions : ['Yes', 'Cancel']
      const actionBtn = (label, i) => {
        const cls = i === 0 ? 'btn yes' : label === 'Not now' || label === 'Cancel' ? 'btn ghost' : 'btn'
        const kbd = i === 0 ? '<kbd>Y</kbd>' : label === 'Not now' || label === 'Cancel' ? '<kbd>N</kbd>' : ''
        return `<button class="${cls}" data-act="sugg" data-v="${esc(label)}">${esc(label)}${kbd}</button>`
      }
      html = `<section class="gate ${pending ? 'pending' : declined ? 'declined' : 'done'}" role="group" aria-label="${pending ? 'Draft, not saved anywhere yet' : declined ? 'Not written' : 'Done'}: ${esc(card.title || '')}">
        <div class="gate-h"><span class="badge ${badgeCls}">${badge}</span><span class="muted">${esc(card.title || '')}${pending ? ' · not saved anywhere yet' : ''}</span><span class="target">${ICON.arrow}CodePlans</span></div>
        <h3>${esc(card.title || '')}</h3>
        ${card.meta ? `<div class="meta muted">${esc(card.meta)}${card.version ? ` · v${esc(card.version)}` : ''}${decisionLabel && card.meta !== 'Proposal' ? ` · ${esc(decisionLabel)}` : ''}</div>` : ''}
        ${items.length ? `<ul class="draft-items">${items.map((it) => `<li><span class="k">${esc(it.label || '')}</span><span>${esc(it.value || '')}</span></li>`).join('')}</ul>` : ''}
        <p class="readback-text">${esc(card.body || '')}</p>
        ${pending ? `<div class="gate-actions">${actions.map(actionBtn).join('')}</div>` : ''}
      </section>`
      break
    }
    case 'review_item':
      // The review item card is pinned in the stage, not repeated in the thread.
      return ''
    default:
      // No generic card: unknown card types render nothing.
      return ''
  }
  if (!html) return ''
  if (Array.isArray(card.keyPoints) && card.keyPoints.length) {
    html += `<div class="meta">Key points</div><ol class="outline">${card.keyPoints.map((p) => `<li><span>${esc(p)}</span></li>`).join('')}</ol>`
  }
  return `<div class="card">${html}</div>`
}

function setupCardHTML() {
  const cfg = S.cfg || {}
  const c = connections()
  const inf = cfg.inference || null
  const linked = c.codeplans === 'ok'
  const prods = S.products || []
  const picked = S.state?.product?.name || null
  const modelLine = inf?.enabled
    ? `Model is on: ${esc(friendlyModel(inf.model))} · ${esc(modelWhere(inf))}. You can change this any time from the model button.`
    : 'Model off · keyword mode. Open Settings to choose a model; Calvin answers from built-in replies only.'
  return `<div class="card"><div class="card-h"><span class="eyebrow">Set up · about a minute</span></div><ol class="setup">
    <li><span class="num ${linked ? 'ok' : ''}">${linked ? ICON.check : '1'}</span><div class="c"><b>Choose where your specs live</b><p>${esc(REGISTRY_COPY)}</p>
      ${registryCardsHtml(cfg.registries || DEFAULT_REGISTRIES, { selected: S.registryPick || cfg.registry || 'codeplans', action: 'registry', connected: linked })}
      ${linked && !S.setupChangeOpen ? `<p class="registry-connected">Connected to CodePlans. <button class="btn ghost" data-act="setupChange">Change</button></p>` : `<div class="keys setup-form"><input id="setupUrl" type="text" autocomplete="off" placeholder="CodePlans URL (e.g. http://localhost:4123)" aria-label="CodePlans URL" value="${esc(cfg.mcpUrl ? String(cfg.mcpUrl).replace(/\/api\/mcp.*$/, '') : 'http://localhost:4123')}" /><input id="setupKey" type="password" autocomplete="off" placeholder="Read key (cpk_…)" aria-label="Read key" /><input id="setupWriteKey" type="password" autocomplete="off" placeholder="Write key (optional, cpk_…)" aria-label="Write key" /><button class="btn solid" data-act="setupConnect">Connect</button></div><p class="hint">Calvin needs a read key to see your work and a write key to record decisions, which it only uses after your yes. You can also <button class="btn ghost" data-act="settings">open Settings</button> to set up a local CodePlans.</p>`}</div></li>
    <li><span class="num ${picked ? 'ok' : ''}">${picked ? ICON.check : '2'}</span><div class="c"><b>Pick a product</b>
      ${!linked ? '<p>Connect your spec registry first — your products come from the registry.</p>' : `<p>Which product are you working in? <span class="muted">A repository folder is optional and stays on this Mac.</span></p>
        ${prods.length ? `<ul class="setup-products">${prods.map((p) => `<li class="${picked === p.name ? 'on' : ''}"><div class="sp-h"><b>${esc(p.name)}</b>${p.description ? `<span class="muted">${esc(p.description)}</span>` : ''}${picked === p.name ? '<span class="badge on">Current</span>' : ''}<button class="btn ${picked === p.name ? 'ghost' : ''}" data-act="pickProduct" data-v="${esc(p.name)}">${picked === p.name ? 'Selected' : 'Use this product'}</button></div>${p.id ? `<div class="keys"><input id="setupFolder-${esc(p.id)}" type="text" autocomplete="off" placeholder="Repository folder (optional)" aria-label="Repository folder for ${esc(p.name)}" value="${esc(p.folder || '')}" /><button class="btn ghost" data-act="setupFolderSave" data-v="${esc(p.id)}">Save folder</button></div>` : ''}</li>`).join('')}</ul>` : '<p class="muted">No products in the registry yet — create one.</p>'}
        <div><button class="btn" data-act="ritual" data-v="start-a-project">New product</button></div>`}
    </div></li>
    <li><span class="num ${inf?.enabled ? 'ok' : ''}">${inf?.enabled ? ICON.check : '3'}</span><div class="c"><b>Choose who answers</b><p>${modelLine}</p></div></li>
    <li><span class="num ${c.voice ? 'ok' : ''}">${c.voice ? ICON.check : '4'}</span><div class="c"><b>Voice (optional)</b><p>Everything works by typing and clicking. Voice is an extra — ${c.voice ? 'the local speech service is running.' : 'the local speech service is not running right now.'}</p></div></li>
  </ol></div>`
}

// ---------- render: thread ----------
function turnHTML(t) {
  if (t.t === 'user') return `<div class="turn user"><div class="bubble">${esc(t.text)}</div><div class="via">${VIA[t.via] || ''}</div></div>`
  if (t.t === 'sys') return `<div class="turn sys"><span>${esc(t.text)}</span></div>`
  if (t.t === 'setup') return `<article class="turn calvin"><div class="who"><b>Calvin</b></div><p class="say"><span class="w on">Hi, I’m Calvin. I run your software factory: I plan with you, hand work to a coding agent, follow what it does, and keep every decision on record in your spec registry. Let’s get connected.</span></p>${setupCardHTML()}</article>`
  if (t.t === 'thinking') return `<div class="turn calvin"><div class="who"><b>Calvin</b><span class="state">Thinking</span></div><p class="ack">${esc(t.ack || '')}</p></div>`
  if (t.t === 'error') return `<section class="errcard" role="alert"><div class="gate-h"><span class="badge err">Not written</span><span class="muted">${esc(clock())}</span></div><h3>${esc(t.title || 'Something went wrong')}</h3><p>${esc(t.body || '')}</p></section>`
  const words = String(t.say || '').split(/\s+/).filter(Boolean)
  const live = S.speakingTurnId === t.id
  const shown = live ? Math.min(S.speakingWord, words.length) : words.length
  // Per-reply label, as in the mockup: "DeepSeek V4.1 Flash · Fireworks · $0.004".
  const infCfg = S.cfg?.inference || null
  const where = t.model ? modelWhere({ provider: t.provider || infCfg?.provider, locality: infCfg?.locality, label: infCfg?.label }) : ''
  const cost = t.model ? (t.costUsd != null ? formatCost(t.costUsd) : 'free') : ''
  const meta = t.model ? `${esc(friendlyModel(t.model))}${where ? ` · ${esc(where)}` : ''}${cost ? ` · ${esc(cost)}` : ''}` : ''
  const looked = t.toolCalls?.length
    ? `<details class="looked"><summary>Looked at ${t.toolCalls.length} step${t.toolCalls.length === 1 ? '' : 's'}</summary><div class="raw mono"><span class="eyebrow">Developer detail</span>${t.toolCalls.map((c) => `<div>${esc(c.name)} · ${c.ok ? 'ok' : 'failed'} · ${esc(c.durationMs ?? 0)} ms${c.summary ? ` · ${esc(String(c.summary).slice(0, 120))}` : ''}</div>`).join('')}</div></details>`
    : ''
  return `<article class="turn calvin"><div class="who"><b>Calvin</b>${live ? '<span class="state live">Speaking</span>' : ''}${meta ? `<span class="meta" title="Model that answered this turn">${meta}</span>` : ''}</div>
    <p class="say" id="say-${t.id}">${words.map((w, i) => `<span class="w${i < shown ? ' on' : ''}">${esc(w)} </span>`).join('')}</p>
    ${cardHTML(t.card, t)}
    ${looked}
  </article>`
}

function renderThread() {
  const el = $('thread')
  if (!el) return
  // Home and the product page are their own screens: the old thread is not
  // shown there (it stays in History).
  el.hidden = !onConversation()
  if (el.hidden) {
    el.innerHTML = ''
    return
  }
  el.innerHTML = `<div class="thread-in">${S.thread.map(turnHTML).join('')}</div>`
  el.scrollTop = el.scrollHeight
}

// ---------- render: suggestions ----------
function suggList() {
  if (S.setupNeeded || !S.sessionId) return ['What can you do?']
  if (S.foreman?.offer) return ['Yes', 'No', 'Snooze it for an hour']
  if (S.state?.pendingConfirmation) return ['Yes', 'Cancel']
  const out = []
  const add = (s) => {
    if (s && !out.includes(s) && out.length < 4) out.push(s)
  }
  const running = focusRunning()
  // A paused review pass (or any paused ritual): resuming is a chip only, never a spoken question.
  if (pausedWalk() && !walkActive()) add('Resume review pass')
  else if (pausedRitual() && !S.state?.ritual) add(`Resume ${pausedRitual().title}`)
  // During a review pass the chips are short actions for the focused item.
  if (walkActive() && S.state?.walkthrough?.phase === 'item') {
    const cursor = Number(S.state.walkthrough.cursor) || 0
    const item = (S.state.walkthrough.agenda || [])[cursor] || null
    const canDecide = item ? item.canDecide !== false : true
    // Never offer Approve (or Request changes) on an item the user cannot decide.
    if (!running && canDecide) add('Approve it')
    add('What changed exactly?')
    add('Do it tomorrow')
    add('Next one')
    if (running) add("What's Claude Code doing?")
    return out
  }
  if (walkActive() && S.state?.walkthrough?.phase === 'between') return ['Next one']
  for (const s of S.suggestions) {
    if (running && /^approve\b/i.test(s)) continue
    add(s)
  }
  if (!out.length) {
    add('Start a review pass')
    add("What's waiting for review")
    add("What's in flight")
  }
  return out
}

function renderSugg() {
  const el = $('sugg')
  if (!el) return
  el.hidden = !onConversation()
  if (el.hidden) {
    el.innerHTML = ''
    return
  }
  const v = S.voiceMode || S.voice === 'listening'
  // Chips stay short (about 40 characters); a long step prompt becomes the
  // input placeholder instead.
  const chips = suggList().filter((s) => String(s).length <= CHIP_MAX)
  el.innerHTML = `<span class="eyebrow">${v ? 'Say or click' : 'Next'}</span>` + chips.map((s) => `<button class="chip" data-act="sugg" data-v="${esc(s)}">${ICON.arrow}${esc(s)}</button>`).join('')
}

// ---------- render: voice state ----------
function renderVoiceState() {
  const el = $('vstate')
  if (!el) return
  const c = connections()
  const map = {
    idle: ['', c.voice ? 'Voice ready' : 'Voice off', 'hold Space to talk, or just type'],
    listening: ['live', 'Listening', S.vdetail ? `“${S.vdetail}”` : 'say something, or ask anything'],
    thinking: ['think', 'Thinking', S.vdetail || ''],
    speaking: ['live', 'Speaking', 'Esc or start typing to interrupt'],
    waiting: ['ask', 'Waiting for your yes', 'Y to confirm · N to hold off'],
  }
  const [cls, b, d] = map[S.voice] || map.idle
  el.className = `vstate ${cls}`
  el.innerHTML = `<b>${esc(b)}</b><span>${esc(d)}</span><span class="keys2"><span>Enter send</span><span>Esc interrupt</span></span>`
  $('mic')?.classList.toggle('on', S.voice === 'listening' || S.voice === 'speaking')
  const bd = document.querySelector('.bdot')
  if (bd) bd.className = `bdot ${S.voice === 'waiting' ? 'ask' : S.voice !== 'idle' ? 'live' : ''}`
  renderSugg()
}

// ---------- render: side panel ----------
// The right pane is one panel, no tabs. During a ritual it is the Now panel
// (Working on / Look at this as / Next); on home and the product page it is
// hidden. Memory and History open as an overlay drawer from ⌘K and Settings.
function connectionsBody() {
  const c = connections()
  return `<div class="psec"><span class="eyebrow">Connections</span><ul class="plist">
      <li><div class="row"><span class="dot ${c.codeplans === 'down' ? 'down' : c.codeplans === 'missing' ? 'missing' : ''}"></span><span class="t">Registry · CodePlans</span><span class="s">${c.codeplans === 'down' ? 'Not answering' : c.codeplans === 'missing' ? 'Not connected' : 'Connected'}</span></div>${c.codeplans !== 'ok' ? '<div class="acts"><button data-act="settings">Open Settings</button><button data-act="refresh">Try again</button></div>' : ''}</li>
      <li><div class="row"><span class="dot ${c.agent ? '' : 'missing'}"></span><span class="t">Claude Code</span><span class="s">${c.agent ? 'Ready' : 'Not found on PATH'}</span></div></li>
      <li><div class="row"><span class="dot ${c.voice ? '' : 'missing'}"></span><span class="t">Voice</span><span class="s">${c.voice ? 'Local speech ready' : 'Speech service not running'}</span></div></li>
    </ul></div>`
}

function memoryBody() {
  if (S.memory.error) return `<div class="psec"><p class="empty">Memory is unavailable: ${esc(S.memory.error)}</p></div>`
  const facts = S.memory.facts || []
  const closed = S.memory.history || []
  const projectName = activeProductName() || 'this product'
  const historyFor = (f) => closed.filter((h) => h.supersededBy === f.id)
  const factHTML = (f) => {
    const prev = historyFor(f)
    const editing = S.memEditing === f.id
    return `<li><div class="row">${editing ? `<input class="mem-edit" id="mem-edit-${esc(f.id)}" value="${esc(f.text)}" aria-label="Edit fact" />` : `<span class="t">${esc(f.text)}</span>`}</div>
      <span class="s">${memoryProvenance(f)}</span>
      ${prev.length && S.openHist[f.id] ? `<div class="prev">${prev.map((h) => `Before: <s>${esc(h.text)}</s><br>${esc(formatDay(h.validFrom))} – ${esc(formatDay(h.validTo))}`).join('<br>')}</div>` : ''}
      <div class="acts">${editing ? `<button data-act="memSave" data-v="${esc(f.id)}">Save</button><button data-act="memCancel">Cancel</button>` : `<button data-act="memEdit" data-v="${esc(f.id)}">Edit</button><button data-act="memRemove" data-v="${esc(f.id)}">Remove</button>${prev.length ? `<button data-act="memHist" data-v="${esc(f.id)}">${S.openHist[f.id] ? 'Hide history' : 'What we believed before'}</button>` : ''}`}</div></li>`
  }
  const userFacts = facts.filter((f) => f.scope !== 'project')
  const projectFacts = facts.filter((f) => f.scope === 'project')
  let b = `<div class="psec"><p class="s muted" style="font-size:12.5px">What Calvin uses to answer you. Nothing is added without your yes, and anything can be removed.</p></div>`
  b += `<div class="psec"><span class="eyebrow">About you</span><ul class="plist">${userFacts.length ? userFacts.map(factHTML).join('') : '<li><span class="s">Nothing yet.</span></li>'}</ul></div>`
  b += `<div class="psec"><span class="eyebrow">About ${esc(projectName)}</span><ul class="plist">${projectFacts.length ? projectFacts.map(factHTML).join('') : '<li><span class="s">Nothing yet.</span></li>'}</ul></div>`
  b += `<div class="psec"><span class="eyebrow">Add a fact</span>${S.memAdding ? `<div class="search mem-add"><input id="memText" placeholder="e.g. We use pnpm workspaces" aria-label="Fact to remember" /><select id="memScope" aria-label="Scope"><option value="user">About you</option><option value="project">About ${esc(projectName)}</option></select><button class="btn" data-act="memAdd">Save</button><button class="btn ghost" data-act="memAddCancel">Cancel</button></div>` : '<div><button class="btn" data-act="memAddOpen">Add fact</button></div>'}</div>`
  const learned = (S.cfg?.rituals || []).filter((r) => r.learned)
  b += `<div class="psec"><span class="eyebrow">Rituals Calvin wrote</span>${learned.length ? `<ul class="plist">${learned.map((r) => `<li><div class="row"><span class="t">${esc(r.title)}</span><button class="btn" data-act="ritual" data-v="${esc(r.id)}" aria-label="Run ${esc(r.title)}">Run</button></div><span class="s">${esc(r.description || '')}${r.steps ? ` · ${r.steps} step${r.steps === 1 ? '' : 's'}` : ''}</span></li>`).join('')}</ul>` : '<p class="empty">None yet. Calvin may suggest one after a session goes well.</p>'}</div>`
  return b
}

function historyBody() {
  const chips = (S.products || []).map((p) => p.name).filter(Boolean).slice(0, 4)
  return `<div class="psec"><div class="search"><label class="sr-only" for="hq"><span class="sr-only">Search sessions and decisions</span></label><input id="hq" placeholder="Search sessions and decisions" value="${esc(S.history.q)}" autocomplete="off" /></div>
      ${chips.length ? `<div class="chips">${chips.map((q) => `<button class="chip" data-act="hq" data-v="${esc(q)}">${esc(q)}</button>`).join('')}</div>` : ''}</div>
      <div class="psec" id="hres">${histResultsHTML()}</div>`
}

function offersBody() {
  const open = S.foreman?.offer
  const pend = S.state?.pendingConfirmation
  let b = `<div class="psec"><span class="eyebrow">Open</span>${open || pend ? `<ul class="plist">
      ${open ? `<li><span class="t">${esc(open.title || 'Calvin')}</span><span class="s">${esc(open.body || open.question || '')}</span><div class="acts"><button data-act="foreman" data-v="yes">Yes</button><button data-act="foreman" data-v="no">Not now</button><button data-act="foreman" data-v="snooze">Snooze 1h</button></div></li>` : ''}
      ${pend ? `<li><span class="t">${esc(pend.title || 'Confirmation')}</span><span class="s">${esc(String(pend.decision || '').replace(/_/g, ' '))} · waiting for your yes</span><div class="acts"><button data-act="sugg" data-v="Yes">Yes</button><button data-act="sugg" data-v="Cancel">Cancel</button></div></li>` : ''}
    </ul>` : '<p class="empty">No open offers.</p>'}</div>`
  b += `<div class="psec"><span class="eyebrow">Earlier</span>${S.pastOffers.length ? `<ul class="plist">${S.pastOffers.map((o) => `<li><span class="t">${esc(o.title)}</span><span class="s">${esc(o.outcome)} · ${esc(o.when)}</span></li>`).join('')}</ul>` : '<p class="empty">No offers handled yet this session.</p>'}</div>`
  b += `<div class="psec"><span class="eyebrow">How offers behave</span><ul class="plist">
      <li><div class="row"><span class="t">Offers</span><button class="switch" role="switch" aria-checked="${S.offersOpen}" aria-label="Proactive offers" data-act="toggleOffers"></button></div><span class="s">One switch turns them all off.</span></li>
      <li><div class="row"><span class="t">Never interrupt a proposal</span><span class="s">Always</span></div><span class="s">Offers wait while Calvin is waiting for your yes.</span></li>
      <li><div class="row"><span class="t">Act without asking</span><span class="s">Never</span></div><span class="s">An offer only acts after you accept it.</span></li>
    </ul></div>`
  return b
}

function nowBody() {
  const st = S.state || {}
  const ritual = st.ritual
  if (!ritual) return ''
  const total = Number(ritual.total) || (ritual.steps || []).length || 1
  const step = Math.min(Number(ritual.stepIndex) + 1, total)
  const item = st.focus?.title || null
  const product = activeProductName()
  const lenses = lensChips(st.lenses)
  const next = nextRituals().slice(0, 2)
  let b = `<div class="psec"><span class="eyebrow">Working on</span><dl class="kvl"><dt>Ritual</dt><dd>${esc(`${ritual.title} · step ${step} of ${total}`)}</dd><dt>Item</dt><dd>${esc(item || '—')}</dd><dt>Product</dt><dd>${esc(product || '—')}</dd></dl></div>`
  b += `<div class="psec"><span class="eyebrow">Look at this as</span><div class="chips">${lenses.map((l) => `<button class="chip" data-act="lens" data-v="${esc(l.value)}">${esc(l.label)}</button>`).join('')}</div></div>`
  if (next.length) {
    b += `<div class="psec"><span class="eyebrow">Next</span><ul class="plist">${next.map((r) => `<li><div class="row"><span class="t">${esc(r.title)}</span><button class="btn" data-act="ritual" data-v="${esc(r.id)}" aria-label="Run ${esc(r.title)}">Run</button></div><span class="s">${esc(r.description || '')}</span></li>`).join('')}</ul></div>`
  }
  return b
}

function renderPanel() {
  const el = $('side')
  if (!el) return
  const drawer = S.drawerView
  const nowMode = !drawer && onConversation() && ritualActive()
  // Hidden on home and the product page; the Now panel during a ritual; the
  // overlay drawer when Memory/History/Offers/Connections is opened.
  el.classList.toggle('hidden', !drawer && !nowMode)
  el.classList.toggle('overlay', Boolean(drawer))
  el.classList.toggle('open', Boolean(drawer))
  $('scrim')?.classList.toggle('on', Boolean(drawer))
  const titles = { memory: 'Memory', history: 'History', offers: 'Offers', context: 'Connections' }
  const head = drawer ? `<div class="phead"><span class="ptitle">${esc(titles[drawer] || '')}</span><button class="x" data-act="closePanel" aria-label="Close panel">${ICON.x}</button></div>` : ''
  const body = drawer === 'memory' ? memoryBody() : drawer === 'history' ? historyBody() : drawer === 'offers' ? offersBody() : drawer === 'context' ? connectionsBody() : nowMode ? nowBody() : ''
  el.innerHTML = `${head}<div class="pbody">${body}</div>`
}

// ---------- ⌘K palette: every ritual, the products, Memory, History, Settings ----------
const PAL_KIND = { ritual: 'Ritual', product: 'Product', memory: 'Panel', history: 'Panel', settings: 'Settings' }
function paletteItems() {
  const q = S.paletteQuery.trim().toLowerCase()
  const items = []
  for (const r of S.cfg?.rituals || []) items.push({ kind: 'ritual', label: r.title, sub: r.description || '', run: () => ACT.ritual(r.id) })
  for (const p of S.products || []) items.push({ kind: 'product', label: p.name, sub: p.description || '', run: () => ACT.product(p.name) })
  items.push({ kind: 'memory', label: 'Memory', sub: 'What Calvin remembers about you and this product', run: () => ACT.openPanel('memory') })
  items.push({ kind: 'history', label: 'History', sub: 'Search past sessions, plans and decisions', run: () => ACT.openPanel('history') })
  items.push({ kind: 'settings', label: 'Settings', sub: 'Spec registry, model, voice, offers', run: () => ACT.settings() })
  return q ? items.filter((it) => `${it.label} ${it.sub}`.toLowerCase().includes(q)) : items
}
function renderPalette() {
  let el = $('palette')
  if (!el) {
    el = document.createElement('div')
    el.id = 'palette'
    el.className = 'palette-overlay'
    el.innerHTML = `<div class="palette" role="dialog" aria-modal="true" aria-label="Commands"><input id="palQ" autocomplete="off" placeholder="Search rituals, products, memory, history…" aria-label="Search commands" /><ul class="pal-list" id="palList" role="listbox"></ul></div>`
    document.body.appendChild(el)
  }
  el.hidden = !S.paletteOpen
  if (!S.paletteOpen) return
  const input = $('palQ')
  if (input && input.value !== S.paletteQuery) input.value = S.paletteQuery
  const list = $('palList')
  const items = paletteItems()
  if (S.paletteIndex >= items.length) S.paletteIndex = Math.max(0, items.length - 1)
  if (list) {
    list.innerHTML = items.length
      ? items.map((it, i) => `<li role="option" aria-selected="${i === S.paletteIndex}"><button class="pal-item ${i === S.paletteIndex ? 'sel' : ''}" data-act="paletteRun" data-v="${i}"><span class="k">${esc(PAL_KIND[it.kind] || it.kind)}</span><span class="t">${esc(it.label)}</span>${it.sub ? `<span class="s">${esc(it.sub)}</span>` : ''}</button></li>`).join('')
      : '<li class="empty">Nothing matches.</li>'
  }
}

function histResultsHTML() {
  const h = S.history
  if (!h.q.trim()) return '<p class="empty">Search past sessions, plans, hand-offs, explanations and decisions.</p>'
  if (h.loading) return '<p class="empty">Searching…</p>'
  if (!h.matches.length) return '<p class="empty">Nothing found. Try fewer words.</p>'
  return `<span class="eyebrow">${h.matches.length} result${h.matches.length === 1 ? '' : 's'}</span>` + h.matches.map((m) => `<button class="hres" data-act="histOpen" data-v="${esc(h.q)}"><span class="eyebrow">${esc(m.kind)}${m.date ? ` · ${esc(m.date)}` : ''}</span><span class="t">${esc(m.text.slice(0, 140))}</span></button>`).join('')
}

async function searchHistory(q) {
  S.history.q = q
  if (!q.trim()) {
    S.history.matches = []
    renderPanel()
    return
  }
  S.history.loading = true
  try {
    const res = await api(`/api/history?q=${encodeURIComponent(q)}&limit=10`)
    S.history.matches = Array.isArray(res.matches) ? res.matches : []
  } catch {
    S.history.matches = []
  }
  S.history.loading = false
  const box = $('hres')
  if (box) box.innerHTML = histResultsHTML()
}

// ---------- render: all ----------
function renderAll() {
  renderTop()
  renderDesk()
  renderStage()
  renderThread()
  renderSugg()
  renderVoiceState()
  renderPanel()
  renderPalette()
  // A long step prompt is the input placeholder for that step, not a chip.
  const inp = $('inp')
  if (inp) {
    const prompt = onConversation() && ritualActive() ? S.state?.ritual?.prompt : null
    inp.placeholder = prompt && String(prompt).length > CHIP_MAX ? `${String(prompt).slice(0, 120)}${String(prompt).length > 120 ? '…' : ''}` : 'Message Calvin, or hold Space to talk'
  }
  $('tSpeak')?.setAttribute('aria-pressed', String(S.speakOn))
  $('tCards')?.setAttribute('aria-pressed', String(S.cardsOn))
}

// ---------- actions ----------
/** Ritual id a chip starts (chips that start a ritual call the ritual path directly). */
function ritualStartForChip(text) {
  const t = String(text || '').trim()
  if (!t) return null
  const m = t.match(/^Start the (.+) ritual$/i)
  if (m) {
    const r = (S.cfg?.rituals || []).find((x) => x.title.toLowerCase() === m[1].toLowerCase() || x.id === m[1])
    return r ? r.id : null
  }
  if (/^(?:start (?:a |the )?)?review pass$/i.test(t)) return 'queue-walkthrough'
  if (/^(?:plan|build) a feature$/i.test(t)) return 'plan-a-feature'
  if (/^record (?:the )?design note$/i.test(t)) return 'record-a-design-note'
  if (/^start a project$/i.test(t)) return 'start-a-project'
  if (/^morning check-?in$/i.test(t)) return 'morning-triage'
  if (/^(?:what claude code built|review what claude code (?:built|changed|did))$/i.test(t)) return 'review-what-the-harness-did'
  if (/^hand off to claude code$/i.test(t)) return 'hand-off-to-harness'
  return null
}

const ACT = {
  // Chat text goes through the router/model.
  sugg: (v, el) => {
    const rid = ritualStartForChip(v)
    if (rid) return ACT.ritual(rid, el)
    return sendTurn(v, { modality: 'card', via: 'click' })
  },
  // Run on a ritual: a direct action — never chat text through the router or the model.
  // A ritual started from a product page is scoped to that product.
  ritual: (id, el) => {
    const r = (S.cfg?.rituals || []).find((x) => x.id === id)
    const title = r?.title || id
    const product = el?.dataset?.product || null
    // Starting a ritual from the setup card finishes first run (e.g. New product).
    if (S.setupNeeded) {
      S.setupNeeded = false
      S.thread = S.thread.filter((t) => t.t !== 'setup')
    }
    return sendTurn(`Started: ${title}`, {
      modality: 'card',
      via: 'click',
      direct: { type: 'start_ritual', ritualId: id, ...(id === 'queue-walkthrough' ? { start: true } : {}), ...(product ? { product } : {}) },
    })
  },
  // Exit pauses the active ritual and returns home.
  exitRitual: () => {
    const title = S.state?.ritual?.title || (pausedWalk() ? 'Review pass' : null)
    return sendTurn(title ? `Exit: ${title}` : 'Exit', { modality: 'card', via: 'click', direct: { type: 'exit_ritual' } })
  },
  // The Calvin breadcrumb: home (pauses an active ritual, same as Exit).
  home: () => {
    if (S.state?.ritual) return ACT.exitRitual()
    S.view = 'home'
    S.productView = null
    S.productMenuOpen = false
    renderAll()
  },
  // Product page: home filtered to one registry product.
  product: (name) => {
    if (!name) return
    S.view = 'product'
    S.productView = name
    S.productMenuOpen = false
    S.pausedMenuOpen = false
    renderAll()
    refreshProducts().then(() => renderAll())
  },
  productMenu: () => {
    S.productMenuOpen = !S.productMenuOpen
    if (S.productMenuOpen) refreshProducts().then(() => renderTop())
    renderTop()
  },
  pausedMenu: () => {
    S.pausedMenuOpen = !S.pausedMenuOpen
    renderStage()
  },
  palette: () => {
    S.paletteOpen = true
    S.paletteQuery = ''
    S.paletteIndex = 0
    renderPalette()
    setTimeout(() => $('palQ')?.focus(), 20)
  },
  closePalette: () => {
    S.paletteOpen = false
    renderPalette()
  },
  paletteRun: (i) => {
    const it = paletteItems()[Number(i)]
    S.paletteOpen = false
    renderPalette()
    it?.run?.()
  },
  // Memory / History / Offers / Connections open as an overlay drawer (no tabs).
  openPanel: (v) => {
    S.drawerView = v
    S.drawer = true
    S.pausedMenuOpen = false
    S.productMenuOpen = false
    renderPanel()
    if (v === 'history') setTimeout(() => $('hq')?.focus(), 30)
  },
  closePanel: () => {
    S.drawerView = null
    S.drawer = false
    renderPanel()
  },
  pickProduct: async (name) => {
    if (!name) return
    S.setupNeeded = false
    S.thread = S.thread.filter((t) => t.t !== 'setup')
    await sendTurn(`Switch to ${name}`, { modality: 'card', via: 'click' })
    S.view = 'home'
    S.productView = null
    renderAll()
  },
  setupFolderSave: async (productId) => {
    const repoPath = $(`setupFolder-${productId}`)?.value?.trim() || ''
    try {
      await api('/api/products/folder', { productId, repoPath }, 'PUT')
      await refreshProducts()
      renderThread()
      toast(repoPath ? 'Folder saved' : 'Folder cleared')
    } catch (err) {
      toast(err.message)
    }
  },
  productFolderSave: async (productId) => {
    const repoPath = $('productFolder')?.value?.trim() || ''
    try {
      await api('/api/products/folder', { productId, repoPath }, 'PUT')
      await refreshProducts()
      renderAll()
      toast(repoPath ? 'Folder saved' : 'Folder cleared')
    } catch (err) {
      toast(err.message)
    }
  },
  review: (v) => {
    const map = { approve: 'Approve it', changes: 'Request changes', comment: 'Comment on it', defer: 'Do it tomorrow', skip: 'Skip it' }
    if (v === 'approve' && focusRunning()) return toast('Claude Code is still working on this — finish or stop it first')
    if (map[v]) sendTurn(map[v], { modality: 'card', via: 'click' })
  },
  foreman: (v) => answerForeman(v),
  closeDrawer: () => ACT.closePanel(),
  model: () => {
    S.modelOpen = !S.modelOpen
    renderTop()
    if (S.modelOpen) loadModels()
  },
  autoModel: () => {
    S.modelOpen = false
    renderTop()
  },
  pickModel: (v) => pickModel(v),
  settings: () => S.settingsUi?.openSettings(),
  wizard: () => S.settingsUi?.openWizard(),
  refresh: async () => {
    if (!S.sessionId) return startSession()
    await refreshDesk()
    await refreshMemory()
    renderAll()
    toast(connections().codeplans === 'ok' ? 'Desk refreshed' : 'CodePlans is still not answering')
  },
  toggleOffers: async () => {
    const next = !S.offersOpen
    try {
      const res = await api('/api/settings/foreman', { enabled: next }, 'PUT')
      S.offersOpen = res.foreman?.enabled === true
      if (S.cfg) S.cfg.foreman = res.foreman || { ...(S.cfg.foreman || {}), enabled: S.offersOpen }
      if (!S.offersOpen) S.foreman = null
      renderAll()
      pollForeman()
    } catch (err) {
      toast(err.message)
    }
  },
  toggleSpeak: () => {
    S.speakOn = !S.speakOn
    if (S.voiceClient) {
      S.voiceClient.muted = !S.speakOn
      if (!S.speakOn) S.voiceClient.stopPlayback()
    }
    if (!S.speakOn && S.speakingTurnId) bargeIn()
    renderAll()
  },
  toggleCards: () => {
    S.cardsOn = !S.cardsOn
    renderAll()
  },
  lens: (v) => sendTurn(`Look at this as ${v}`, { modality: 'card', via: 'click' }),
  focusGate: () => {
    const el = document.querySelector('.gate.pending') || document.querySelector('.igate')
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    el?.querySelector('.btn.yes')?.focus()
  },
  hq: (v) => {
    searchHistory(v)
    renderPanel()
  },
  histOpen: (q) => {
    sendTurn(`Search past sessions for ${q}`, { modality: 'card', via: 'click' })
  },
  memEdit: (v) => {
    S.memEditing = v
    renderPanel()
    setTimeout(() => $(`mem-edit-${v}`)?.focus(), 20)
  },
  memCancel: () => {
    S.memEditing = null
    renderPanel()
  },
  memSave: async (v) => {
    const input = $(`mem-edit-${v}`)
    const text = input?.value?.trim()
    if (!text) return toast('A fact needs some text')
    try {
      await api(`/api/memory/${encodeURIComponent(v)}`, { text }, 'PATCH')
      S.memEditing = null
      await refreshMemory()
      renderPanel()
    } catch (err) {
      toast(err.message)
    }
  },
  memRemove: async (v) => {
    try {
      await api(`/api/memory/${encodeURIComponent(v)}`, undefined, 'DELETE')
      await refreshMemory()
      renderPanel()
    } catch (err) {
      toast(err.message)
    }
  },
  memHist: (v) => {
    S.openHist[v] = !S.openHist[v]
    renderPanel()
  },
  setupProject: async () => {
    const name = $('setupProjectName')?.value?.trim() || ''
    const repoPath = $('setupRepoPath')?.value?.trim() || ''
    if (!name) return toast('Give the project a name')
    try {
      await api('/api/projects', { name, repoPath })
      S.setupProject = { name, repoPath, saved: true }
      renderThread()
      toast('Project saved')
    } catch (err) {
      toast(err.message)
    }
  },
  registry: (v) => {
    if (v !== 'codeplans') return
    S.registryPick = 'codeplans'
    S.setupChangeOpen = false
    renderThread()
  },
  setupChange: () => {
    S.setupChangeOpen = true
    renderThread()
  },
  setupConnect: async () => {
    const url = $('setupUrl')?.value?.trim() || ''
    const apiKey = $('setupKey')?.value?.trim() || ''
    const writeApiKey = $('setupWriteKey')?.value?.trim() || ''
    if (!url) return toast('Enter your CodePlans URL')
    if (!apiKey) return toast('Enter your CodePlans read key (cpk_…)')
    try {
      const res = await api('/api/settings/account', { url, apiKey, ...(writeApiKey ? { writeApiKey } : {}) }, 'PUT')
      if (res.ok === false) throw new Error(res.error?.message || res.error || 'Could not connect')
      S.cfg = await api('/api/config')
      S.setupChangeOpen = false
      // The setup card stays: step 1 is done and step 2 (Pick a product) opens.
      if (!S.sessionId) await startSession({ keepSetup: true })
      else {
        S.setupNeeded = true
        S.view = 'conversation'
        renderAll()
      }
      await refreshProducts()
      renderAll()
      toast(res.reachable === false ? 'Saved — CodePlans did not answer the test yet' : 'Connected to CodePlans')
    } catch (err) {
      toast(err.message)
    }
  },
  memAddOpen: () => {
    S.memAdding = true
    renderPanel()
    setTimeout(() => $('memText')?.focus(), 20)
  },
  memAddCancel: () => {
    S.memAdding = false
    renderPanel()
  },
  memAdd: async () => {
    const text = $('memText')?.value?.trim()
    const scope = $('memScope')?.value === 'project' ? 'project' : 'user'
    if (!text) return toast('A fact needs some text')
    try {
      await api('/api/memory', { text, scope, projectId: S.desk?.projects?.active?.id || null })
      S.memAdding = false
      await refreshMemory()
      renderPanel()
      toast('Saved to memory')
    } catch (err) {
      toast(err.message)
    }
  },
}

async function loadModels() {
  const inf = S.cfg?.inference
  if (!inf) return
  try {
    const body = { provider: inf.provider, model: inf.model, enabled: true }
    if (inf.preset) body.preset = inf.preset
    if (inf.baseUrl) body.baseUrl = inf.baseUrl
    const res = await api('/api/settings/inference/models', body)
    S.models = Array.isArray(res.models) ? res.models : []
  } catch {
    S.models = []
  }
  renderTop()
}

async function pickModel(model) {
  const inf = S.cfg?.inference
  if (!inf) return
  try {
    const body = { provider: inf.provider, model, enabled: true }
    if (inf.preset) body.preset = inf.preset
    if (inf.baseUrl) body.baseUrl = inf.baseUrl
    await api('/api/settings/inference', body, 'PUT')
    S.cfg = await api('/api/config')
    S.modelOpen = false
    pushTurn({ t: 'sys', text: `Model set to ${model}` })
    renderAll()
  } catch (err) {
    toast(err.message)
  }
}

// ---------- voice ring ----------
function draw(t) {
  const c = $('vc')
  if (!c) return
  const x = c.getContext('2d')
  const W = c.width
  const cx = W / 2
  const r = W * 0.31
  const n = 40
  const v = S.voice || 'idle'
  x.clearRect(0, 0, W, W)
  const css = getComputedStyle(document.documentElement)
  x.strokeStyle = css.getPropertyValue(v === 'waiting' ? '--ask' : v === 'listening' || v === 'speaking' ? '--live' : v === 'thinking' ? '--muted' : '--line2').trim()
  x.lineWidth = 2.4
  x.lineCap = 'round'
  const tt = reduceMotion ? 0 : t
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 - Math.PI / 2
    let amp = 2
    if (v === 'listening') amp = 2 + Math.abs(Math.sin(tt / 150 + i * 1.7)) * 6 * (0.55 + 0.45 * Math.sin(tt / 380 + i * 0.6))
    else if (v === 'speaking') amp = 2 + (Math.sin(tt / 110 + i * 0.55) + 1) * 3.5
    else if (v === 'thinking') {
      const h = (tt / 40) % n
      const d = Math.min(Math.abs(i - h), n - Math.abs(i - h))
      amp = d < 6 ? 8 - d : 2
    } else if (v === 'waiting') amp = 4 + Math.sin(tt / 480) * 1.2
    x.beginPath()
    x.moveTo(cx + Math.cos(a) * r, cx + Math.sin(a) * r)
    x.lineTo(cx + Math.cos(a) * (r + amp), cx + Math.sin(a) * (r + amp))
    x.stroke()
  }
  requestAnimationFrame(draw)
}

// ---------- events ----------
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]')
  if (S.modelOpen && !e.target.closest('.mwrap')) {
    S.modelOpen = false
    renderTop()
  }
  if (S.productMenuOpen && !e.target.closest('.crumb-prod')) {
    S.productMenuOpen = false
    renderTop()
  }
  if (S.pausedMenuOpen && !e.target.closest('.paused-line')) {
    S.pausedMenuOpen = false
    if (onConversation()) renderStage()
  }
  if (e.target.id === 'palette') {
    ACT.closePalette()
    return
  }
  if (!el) return
  const act = ACT[el.dataset.act]
  if (act) act(el.dataset.v, el)
})

document.addEventListener('input', (e) => {
  if (e.target.id === 'palQ') {
    S.paletteQuery = e.target.value || ''
    S.paletteIndex = 0
    renderPalette()
    return
  }
  if (e.target.id === 'hq') {
    const q = e.target.value
    S.history.q = q
    clearTimeout(S.histTimer)
    S.histTimer = setTimeout(() => searchHistory(q), 180)
  }
  if (e.target.id === 'inp' && S.speakingTurnId) bargeIn()
})

document.addEventListener('submit', (e) => {
  if (e.target.id !== 'form') return
  e.preventDefault()
  const i = $('inp')
  const v = i.value
  i.value = ''
  sendTurn(v, { modality: 'text', via: 'typed' })
})

$('mic')?.addEventListener('click', micToggle)

document.addEventListener('keydown', (e) => {
  const inField = ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName)
  if (S.paletteOpen) {
    const items = paletteItems()
    if (e.key === 'Escape') {
      e.preventDefault()
      ACT.closePalette()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      S.paletteIndex = Math.min(items.length - 1, S.paletteIndex + 1)
      renderPalette()
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      S.paletteIndex = Math.max(0, S.paletteIndex - 1)
      renderPalette()
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      ACT.paletteRun(S.paletteIndex)
      return
    }
  }
  if (e.key === 'Escape') {
    if (S.modelOpen) {
      S.modelOpen = false
      renderTop()
      return
    }
    if (S.productMenuOpen) {
      S.productMenuOpen = false
      renderTop()
      return
    }
    if (S.drawerView) {
      ACT.closePanel()
      return
    }
    if (S.speakingTurnId) {
      bargeIn()
      e.preventDefault()
      return
    }
    // Esc with nothing pending exits the active ritual (pauses it, back home).
    if (!S.state?.pendingConfirmation && S.state?.ritual) {
      e.preventDefault()
      ACT.exitRitual()
    }
    return
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    ACT.palette()
    return
  }
  if (inField || e.metaKey || e.ctrlKey || e.altKey) return
  if (e.key === ' ') {
    e.preventDefault()
    if (!e.repeat) micToggle()
    return
  }
  if (e.key === '/') {
    e.preventDefault()
    $('inp')?.focus()
    return
  }
  const k = e.key.toLowerCase()
  if (S.state?.pendingConfirmation) {
    if (k === 'y') sendTurn('Yes', { modality: 'keyboard', via: 'keyboard' })
    if (k === 'n') sendTurn('Cancel', { modality: 'keyboard', via: 'keyboard' })
    return
  }
  if (walkActive() && S.state?.walkthrough?.phase === 'item') {
    const cursor = Number(S.state.walkthrough.cursor) || 0
    const item = (S.state.walkthrough.agenda || [])[cursor] || null
    const canDecide = item ? item.canDecide !== false : true
    // Approve (A) and Request changes (R) are only offered when the user can decide.
    const map = canDecide ? { a: 'approve', r: 'changes', c: 'comment', d: 'defer', s: 'skip' } : { c: 'comment', d: 'defer', s: 'skip' }
    if (map[k]) {
      e.preventDefault()
      ACT.review(map[k])
    }
  }
})

// ---------- init ----------
async function init() {
  renderAll()
  try {
    S.cfg = await api('/api/config')
    S.offersOpen = S.cfg?.foreman?.enabled === true
  } catch (err) {
    toast(`Config failed: ${err.message}`)
  }
  S.settingsUi = createSettingsUi({
    api,
    toast,
    openPanel: (v) => ACT.openPanel(v),
    onSettingsChanged: async () => {
      try {
        S.cfg = await api('/api/config')
        S.offersOpen = S.cfg?.foreman?.enabled === true
        if (!S.sessionId && !S.cfg.needsSetup) await startSession()
        else await refreshDesk()
        renderAll()
      } catch (err) {
        toast(`Config refresh failed: ${err.message}`)
      }
    },
  })
  window.calvinOpenSettings = () => S.settingsUi.openSettings()
  window.calvinOpenWizard = () => S.settingsUi.openWizard()
  requestAnimationFrame(draw)
  renderAll()
  if (S.cfg?.needsSetup) {
    // First run: one in-conversation setup card (registry, then Pick a
    // product, model, voice). No wizard modal pops over it; Settings can still
    // open the wizard.
    S.setupNeeded = true
    S.view = 'conversation'
    S.thread.push({ t: 'setup', id: S.nextId++ })
    renderAll()
    return
  }
  await startSession()
  setInterval(pollForeman, 3000)
  if (window.codeplansDesktop?.onToggleVoice) window.codeplansDesktop.onToggleVoice(micToggle)
}

init()
