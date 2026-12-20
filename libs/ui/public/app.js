/* Calvin — browser front-end (Calvin shell).
 *
 * Layout and states follow docs/calvin-mockup-1.html: a single reactive ring
 * (idle / listening / thinking / tool call / speaking / confirm), a card that
 * follows the conversation, captions with word-by-word highlighting, and an
 * "up next" panel fed by the orchestrator's own suggestions.
 *
 * One conversation engine, three ways in: voice transcripts (via the speech
 * service), typed text (the composer) and card/suggestion clicks all POST the
 * same turn to /api/turn and render the same TurnResult (reply, spoken form,
 * card, offers, suggestions). The spoken form and the card can each be
 * switched off in the header.
 */

import { VoiceClient } from '/voice-client.js'
import { createSettingsUi } from '/settings.js'

const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const APP_MODE = document.body.dataset.app || 'calvin-harness'

let sessionId = null
let busy = false
let voice = null
let voiceConnected = false
let voiceConfig = { voiceUrl: null }
let inferenceConfig = { enabled: false, model: null }
let voiceSettings = { voice: 'af_heart', speed: 1.0, label: '' }
let appConfig = null
let settingsUi = null
let sessionState = null
let lastCard = null
let foremanCardActive = false
let seenIntents = new Set()
let lastQueueRows = []
let sayTimer = null
let sayDone = null

const els = {
  connDot: $('connDot'),
  crumbs: $('crumbs'),
  statusAccount: $('statusAccount'),
  statusInference: $('statusInference'),
  statusVoice: $('statusVoice'),
  userSelect: $('userSelect'),
  startBtn: $('startBtn'),
  resetBtn: $('resetBtn'),
  settingsBtn: $('settingsBtn'),
  ctx: $('ctx'),
  ritual: $('ritual'),
  trace: $('trace'),
  stage: $('stage'),
  ring: $('ring'),
  modeLabel: $('modeLabel'),
  modeSub: $('modeSub'),
  pivotTag: $('pivotTag'),
  card: $('card'),
  cardIn: $('cardIn'),
  you: $('you'),
  says: $('says'),
  talkBtn: $('talkBtn'),
  textForm: $('textForm'),
  textInput: $('textInput'),
  sendBtn: $('sendBtn'),
  ttsToggle: $('ttsToggle'),
  cardToggle: $('cardToggle'),
  toast: $('toast'),
  sugg: $('sugg'),
  queue: $('queue'),
  queueHead: $('queueHead'),
  lenses: $('lenses'),
  rituals: $('rituals'),
  products: $('products'),
  foot: $('foot'),
}

/** Spoken form and card can each be switched off. */
const spokenOn = () => els.ttsToggle?.checked !== false
const cardOn = () => els.cardToggle?.checked !== false

function toast(message, ms = 4000) {
  els.toast.textContent = message
  els.toast.hidden = false
  clearTimeout(toast._t)
  toast._t = setTimeout(() => (els.toast.hidden = true), ms)
}

async function api(path, body, method) {
  const verb = method || (body === undefined ? 'GET' : 'POST')
  const res = await fetch(path, {
    method: verb,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

// ---------- ring + modes ----------
const MODES = {
  idle: { color: '#8b94a1', label: 'Ready', sub: 'Hold space or click the mic' },
  listening: { color: '#5cc8b5', label: 'Listening', sub: 'Tap the mic to stop' },
  thinking: { color: '#e6e8eb', label: 'Thinking', sub: 'Routing on device' },
  tool: { color: '#e9a23b', label: 'CodePlans', sub: 'Calling a tool' },
  speaking: { color: '#5cc8b5', label: 'Speaking', sub: 'Esc to interrupt' },
  confirm: { color: '#e9a23b', label: 'Say “yes”', sub: 'or “cancel”' },
}
let mode = 'idle'
let modeSince = performance.now()
let ringSegments = 4
let ringRaf = null
const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches

function setMode(next, sub) {
  if (!MODES[next]) next = 'idle'
  if (mode !== next) modeSince = performance.now()
  mode = next
  document.documentElement.style.setProperty('--mode', MODES[mode].color)
  if (els.modeLabel) els.modeLabel.textContent = MODES[mode].label
  if (els.modeSub) els.modeSub.textContent = sub ?? MODES[mode].sub
  if (els.talkBtn) {
    els.talkBtn.classList.toggle('live', mode === 'listening' || mode === 'speaking')
    els.talkBtn.classList.toggle('speaking', mode === 'speaking')
  }
}

function sizeRing() {
  const c = els.ring
  if (!c) return
  const dpr = window.devicePixelRatio || 1
  const rect = c.getBoundingClientRect()
  const w = Math.max(1, Math.round(rect.width * dpr))
  const h = Math.max(1, Math.round(rect.height * dpr))
  if (c.width !== w || c.height !== h) {
    c.width = w
    c.height = h
  }
}

function drawRing(now) {
  const c = els.ring
  if (!c) return
  sizeRing()
  const ctx = c.getContext('2d')
  const w = c.width
  const h = c.height
  ctx.clearRect(0, 0, w, h)
  const cx = w / 2
  const cy = h / 2
  const R = Math.min(w, h) * 0.34
  const t = reduceMotion ? 0 : (now - modeSince) / 1000
  const color = MODES[mode].color
  ctx.lineCap = 'round'
  ctx.strokeStyle = color
  ctx.fillStyle = color
  const line = Math.max(1.5, Math.min(w, h) * 0.008)

  if (mode === 'idle') {
    ctx.globalAlpha = 0.7
    ctx.lineWidth = line
    ctx.beginPath()
    ctx.arc(cx, cy, R, 0, Math.PI * 2)
    ctx.stroke()
  } else if (mode === 'listening') {
    const n = 56
    ctx.lineWidth = line * 1.1
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2
      const amp = 0.12 + 0.1 * Math.abs(Math.sin(t * 2.4 + i * 0.7)) + 0.05 * Math.sin(t * 5.1 + i * 1.3)
      const r0 = R
      const r1 = R * (1 + amp)
      ctx.globalAlpha = 0.45 + 0.45 * Math.abs(Math.sin(t * 1.7 + i * 0.4))
      ctx.beginPath()
      ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0)
      ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1)
      ctx.stroke()
    }
    ctx.globalAlpha = 0.9
    ctx.lineWidth = line
    ctx.beginPath()
    ctx.arc(cx, cy, R * 0.94, 0, Math.PI * 2)
    ctx.stroke()
  } else if (mode === 'thinking') {
    ctx.lineWidth = line * 1.3
    for (let k = 0; k < 3; k++) {
      const start = t * (1.2 + k * 0.35) + (k * Math.PI * 2) / 3
      ctx.globalAlpha = 0.9 - k * 0.22
      ctx.beginPath()
      ctx.arc(cx, cy, R * (0.82 + k * 0.11), start, start + Math.PI * 0.7)
      ctx.stroke()
    }
  } else if (mode === 'tool') {
    const segs = Math.max(2, Math.min(8, ringSegments))
    ctx.lineWidth = line * 2
    for (let i = 0; i < segs; i++) {
      const a0 = t * 0.6 + (i / segs) * Math.PI * 2
      const span = (Math.PI * 2) / segs - 0.22
      ctx.globalAlpha = 0.55 + 0.4 * Math.abs(Math.sin(t * 2 + i))
      ctx.beginPath()
      ctx.arc(cx, cy, R, a0, a0 + span)
      ctx.stroke()
    }
  } else if (mode === 'speaking') {
    ctx.lineWidth = line * 1.6
    ctx.beginPath()
    const steps = 140
    for (let i = 0; i <= steps; i++) {
      const a = (i / steps) * Math.PI * 2
      const wave = 0.07 * Math.sin(a * 6 + t * 4.2) + 0.035 * Math.sin(a * 11 - t * 3.1)
      const r = R * (1 + wave)
      const x = cx + Math.cos(a) * r
      const y = cy + Math.sin(a) * r
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.closePath()
    ctx.globalAlpha = 0.95
    ctx.stroke()
    ctx.globalAlpha = 0.25
    ctx.beginPath()
    ctx.arc(cx, cy, R * 0.72, 0, Math.PI * 2)
    ctx.stroke()
  } else if (mode === 'confirm') {
    ctx.lineWidth = line * 3.4
    ctx.globalAlpha = 0.95
    ctx.beginPath()
    ctx.arc(cx, cy, R, 0, Math.PI * 2)
    ctx.stroke()
    ctx.globalAlpha = 0.35
    ctx.lineWidth = line * 1.2
    ctx.beginPath()
    ctx.arc(cx, cy, R * 0.8, 0, Math.PI * 2)
    ctx.stroke()
  }
  ctx.globalAlpha = 1
}

function startRing() {
  if (ringRaf) return
  const loop = (now) => {
    drawRing(now)
    ringRaf = requestAnimationFrame(loop)
  }
  ringRaf = requestAnimationFrame(loop)
}

// ---------- captions ----------
function setUserCaption(text, { pin = false } = {}) {
  if (!els.you) return
  els.you.innerHTML = text ? `<span class="who">You</span>${pin ? '<span class="pin">pinned</span>' : ''}<span>${esc(text)}</span>` : ''
}

function say(text, { instant = false } = {}) {
  if (!els.says) return
  if (sayTimer) clearInterval(sayTimer)
  if (sayDone) clearTimeout(sayDone)
  const words = String(text || '').split(/\s+/).filter(Boolean)
  els.says.innerHTML = words.map((w, i) => `<span class="w${instant ? ' on' : ''}" data-w="${i}">${esc(w)}</span>`).join(' ')
  const spans = [...els.says.querySelectorAll('.w')]
  if (instant || reduceMotion || !spans.length) {
    spans.forEach((s) => s.classList.add('on'))
    finishSpeaking()
    return
  }
  // Reveal words over a natural speaking pace (~190 wpm), capped at 7 s.
  const stepMs = Math.min(340, Math.max(85, 7000 / words.length))
  let i = 0
  sayTimer = setInterval(() => {
    spans[i]?.classList.add('on')
    i++
    if (i >= spans.length) {
      clearInterval(sayTimer)
      sayTimer = null
      finishSpeaking()
    }
  }, stepMs)
}

function finishSpeaking() {
  if (mode === 'speaking') setMode(voiceConnected ? 'listening' : 'idle')
  else if (mode === 'thinking' || mode === 'tool') setMode(voiceConnected ? 'listening' : 'idle')
}

function stopSaying() {
  if (sayTimer) clearInterval(sayTimer)
  sayTimer = null
  els.says?.querySelectorAll('.w').forEach((s) => s.classList.add('on'))
}

// ---------- cards ----------
function renderCard(card) {
  if (!card || !els.cardIn) {
    els.stage?.classList.remove('hasCard')
    return
  }
  let html = ''
  const kind = `<div class="kind"><span>${esc(card.kindLabel || '')}</span><span class="mono">${esc(card.meta || '')}</span></div>`
  switch (card.type) {
    case 'queue': {
      const rows = card.rows || []
      html = `${kind}<h3>${esc(card.title || '')}</h3>
        <div class="rows">${rows.map((r, i) => `
          <div class="r" data-queue="${i}">
            <span class="sec ${esc((r.section || '').toLowerCase())}">${esc(r.sectionLabel || r.section || '')}</span>
            <span>${esc(r.title || '')}</span>
            <span class="badge">${esc(r.effort || r.meta || '')}</span>
            <span class="why">${esc(r.why || '')}</span>
          </div>`).join('')}</div>
        ${rows.length ? '<div class="badges"><span class="badge">Click an item to open it</span></div>' : ''}`
      break
    }
    case 'spec': {
      html = `${kind}<h3>${esc(card.title || '')}</h3>
        <div class="meta">${esc(card.meta || '')}</div>
        <div class="prose"><p>${esc(card.body || '')}</p></div>`
      break
    }
    case 'section': {
      const sentences = String(card.text || '')
        .replace(/^#{1,6}\s+.*$/gm, '')
        .replace(/\s+/g, ' ')
        .split(/(?<=[.!?])\s+/)
        .filter(Boolean)
      html = `${kind}<h3>${esc(card.title || '')}</h3>
        <div class="meta">${esc(card.meta || '')}</div>
        <div class="prose"><p>${sentences.map((s, i) => `<span data-s="${i}">${esc(s)}</span>`).join(' ')}</p></div>
        ${(card.outline || []).length ? `<ul class="outline">${card.outline.map((s, i) => `<li class="${s.current ? 'cur' : ''}"><span>${i + 1}. ${esc(s.heading)}</span><span class="d${s.comments ? ' chg' : ''}">${s.comments ? s.comments + ' open' : s.current ? 'reading' : ''}</span></li>`).join('')}</ul>` : ''}`
      break
    }
    case 'diff': {
      const changeClass = { added: 'add', changed: 'chg', removed: 'rem' }
      html = `${kind}<h3>${esc(card.title || '')}</h3>
        <div class="meta">${esc(card.meta || '')}</div>
        <ul class="outline">${(card.sections || []).map((s) => `<li><span>${esc(s.heading)}</span><span class="d ${changeClass[s.change] || ''}">${esc(s.change)}${s.linesAdded || s.linesRemoved ? ` +${s.linesAdded || 0} −${s.linesRemoved || 0}` : ''}</span></li>`).join('')}</ul>`
      break
    }
    case 'reply': {
      html = `${kind}<h3>${esc(card.title || '')}</h3>
        <div class="meta">${esc(card.meta || '')}</div>
        <div class="prose"><p>${esc(card.body || '')}</p></div>`
      break
    }
    case 'ritual': {
      const choices = card.choices || []
      html = `${kind}<h3>${esc(card.title || '')}</h3>
        <div class="meta">${esc(card.meta || '')}</div>
        ${choices.length ? `<div class="sugg" style="margin-bottom:12px">${choices.map((c, i) => `<button data-say="${esc(c.utterance || c.label)}" data-action="choice:${i}"><span class="q">›</span>${esc(c.label || c.utterance)}</button>`).join('')}</div>` : ''}
        <ul class="outline">${(card.steps || []).map((s, i) => `<li class="${s.status === 'now' ? 'cur' : ''}"><span>${i + 1}. ${esc(s.title)}</span><span class="d${s.status === 'done' ? ' add' : s.status === 'now' ? ' chg' : ''}">${s.status === 'done' ? 'done' : s.status === 'now' ? 'now' : ''}</span></li>`).join('')}</ul>`
      break
    }
    case 'foreman': {
      html = `${kind}<h3>${esc(card.title || 'Calvin')}</h3>
        ${card.body ? `<div class="prose"><p>${esc(card.body)}</p></div>` : ''}
        ${card.question ? `<div class="meta" style="margin-top:10px">${esc(card.question)}</div>` : ''}
        <div class="gateBtns">
          <button class="btn pri" data-say="Yes" data-action="foreman:yes">Yes</button>
          <button class="btn" data-say="No" data-action="foreman:no">No</button>
          <button class="btn" data-say="Snooze" data-action="foreman:snooze">Snooze 30 min</button>
        </div>`
      break
    }
    case 'confirm': {
      const decisionLabel = String(card.decision || '').replace(/_/g, ' ')
      html = `${kind}<h3>${esc(card.title || '')}</h3>
        <dl class="readback">
          <dt>Item</dt><dd>${esc(card.title || '')}</dd>
          ${card.version ? `<dt>Version</dt><dd class="mono">v${esc(card.version)}</dd>` : ''}
          <dt>Action</dt><dd>${esc(decisionLabel)}</dd>
          ${card.until ? `<dt>Until</dt><dd>${esc(new Date(card.until).toLocaleString())}</dd>` : ''}
          <dt>Channel</dt><dd>Voice</dd>
        </dl>
        <div class="gateBtns"><button class="btn pri" data-say="Yes" data-action="confirm">Yes</button><button class="btn" data-say="Cancel" data-action="cancel">Cancel</button></div>`
      break
    }
    default: {
      html = `${kind}<h3>${esc(card.title || '')}</h3>
        ${card.meta ? `<div class="meta">${esc(card.meta)}</div>` : ''}
        ${card.body ? `<div class="prose"><p>${esc(card.body)}</p></div>` : ''}`
    }
  }
  if (Array.isArray(card.keyPoints) && card.keyPoints.length) {
    html += `<div class="meta" style="margin-top:12px">Key points</div><ol class="outline">${card.keyPoints.map((p) => `<li><span>${esc(p)}</span></li>`).join('')}</ol>`
  }
  els.cardIn.innerHTML = html
  els.stage?.classList.add('hasCard')
  // Section sentence highlight while the reply is spoken.
  const spans = [...els.cardIn.querySelectorAll('.prose span[data-s]')]
  if (spans.length) {
    spans.forEach((s, i) => {
      setTimeout(() => {
        spans.forEach((x) => x.classList.remove('live'))
        spans.slice(0, i + 1).forEach((x) => x.classList.add('said'))
        s.classList.add('live')
      }, 250 + i * 900)
    })
  }
}

function renderSuggestions(list) {
  if (!els.sugg) return
  const items = Array.isArray(list) ? list : []
  if (!items.length) {
    els.sugg.innerHTML = '<span class="empty">No suggestions yet.</span>'
    return
  }
  els.sugg.innerHTML = items.map((s, i) => `<button data-say="${esc(s)}" data-action="suggest:${i}"><span class="q">›</span>${esc(s)}</button>`).join('')
}

function renderQueue(card) {
  if (!els.queue || !card) return
  if (card.type === 'queue' && Array.isArray(card.rows)) {
    lastQueueRows = card.rows
    if (els.queueHead) els.queueHead.textContent = `${card.kindLabel || 'This pass'} · ${card.rows.length} item${card.rows.length === 1 ? '' : 's'}`
    els.queue.innerHTML = card.rows.length
      ? card.rows.map((r, i) => `<button class="item" data-queue="${i}"><span class="t"><span>${esc(r.title || '')}</span><span class="empty">${esc(r.sectionLabel || '')}</span></span><span class="w">${esc(r.meta || r.why || '')}</span></button>`).join('')
      : '<span class="empty">Nothing in this list.</span>'
  }
}

function renderTrace(calls) {
  if (!els.trace || !calls?.length) return
  if (els.trace.querySelector('.empty')) els.trace.innerHTML = ''
  for (const call of calls) {
    const div = document.createElement('div')
    if (!call.ok) div.classList.add('fail')
    const args = JSON.stringify(call.args || {})
    div.innerHTML = `<b>${esc(call.name)}</b><span>${call.durationMs} ms</span>`
    div.title = `${call.name} ${args}`
    els.trace.prepend(div)
  }
  while (els.trace.children.length > 10) els.trace.lastElementChild.remove()
}

// ---------- session state ----------
function renderStatus() {
  if (els.statusInference) {
    if (inferenceConfig.enabled) {
      const short = String(inferenceConfig.model || 'local').split('/').pop().replace(/-4bit$/i, '')
      const where = inferenceConfig.locality === 'cloud' ? 'cloud · leaves this Mac' : 'local'
      const tierLabel = inferenceConfig.tier === 'model-led' ? ' · model-led' : ''
      els.statusInference.textContent = `${short} · ${where}${tierLabel}`
    } else {
      els.statusInference.textContent = 'inference off'
    }
  }
  if (els.statusVoice) {
    const short = voiceSettings.label ? voiceSettings.label.split(' — ')[0] : voiceSettings.voice || 'af_heart'
    els.statusVoice.textContent = `Kokoro · ${short} ${Number(voiceSettings.speed || 1).toFixed(1)}×`
  }
  if (els.statusAccount && appConfig) {
    els.statusAccount.textContent = appConfig.demoMode ? 'CodePlans · demo keys' : 'CodePlans · account'
  }
}

function renderCrumbs() {
  if (!els.crumbs) return
  const s = sessionState || {}
  const parts = []
  if (s.product) parts.push(`<b>${esc(s.product.name)}</b>`)
  if (s.asset) parts.push(`<b>${esc(s.asset.name)}</b>`)
  if (s.focus) parts.push(`<b>${esc(s.focus.title)}</b><span>v${esc(s.focus.version)}</span>`)
  els.crumbs.innerHTML = parts.length ? parts.join('<span class="sep">›</span>') : '<span class="empty">No product open</span>'
}

function renderCtx() {
  if (!els.ctx) return
  const s = sessionState || {}
  const lens = s.lens ? String(s.lens).replace(/_/g, ' ') : '—'
  els.ctx.innerHTML = `
    <dt>User</dt><dd title="${esc(s.user?.name || '')}">${esc(s.user?.name || '—')}</dd>
    <dt>Lens</dt><dd>${esc(lens)}</dd>
    <dt>Product</dt><dd>${esc(s.product?.name || '—')}</dd>
    <dt>Asset</dt><dd>${esc(s.asset?.name || '—')}</dd>
    <dt>Focus</dt><dd>${esc(s.focus ? `${s.focus.title} v${s.focus.version}` : '—')}</dd>`
  if (els.pivotTag) {
    const tag = s.pendingConfirmation ? `${String(s.pendingConfirmation.decision).replace(/_/g, ' ')} · ${s.pendingConfirmation.title}` : ''
    els.pivotTag.textContent = tag
    els.pivotTag.classList.toggle('on', Boolean(tag))
  }
}

const RITUAL_STEPS = [
  { key: 'queue', label: 'Open the queue', intents: ['my_work', 'needs_you', 'review_queue', 'review_section', 'panel'] },
  { key: 'pick', label: 'Pick an item', intents: ['read_item', 'read_focus', 'read_reply', 'switch_asset', 'switch_product'] },
  { key: 'deep', label: 'Go deeper', intents: ['diff_spec', 'read_section', 'explain_why', 'search'] },
  { key: 'decide', label: 'Decide', intents: ['confirm', 'decide', 'propose_decision', 'defer_item'] },
]

function renderRitual() {
  if (!els.ritual) return
  const active = sessionState?.ritual
  if (active && Array.isArray(active.steps) && active.steps.length) {
    els.ritual.innerHTML = active.steps.map((step, i) => {
      const cls = step.status === 'done' ? 'done' : step.status === 'now' ? 'now' : ''
      return `<li class="${cls}"><span class="n">${step.status === 'done' ? '✓' : i + 1}</span>${esc(step.title)}</li>`
    }).join('')
    return
  }
  let current = 0
  const done = RITUAL_STEPS.map((step, i) => {
    const hit = step.intents.some((x) => seenIntents.has(x))
    if (hit) current = Math.max(current, i + 1)
    return hit
  })
  els.ritual.innerHTML = RITUAL_STEPS.map((step, i) => {
    const cls = done[i] ? 'done' : i === current ? 'now' : ''
    return `<li class="${cls}"><span class="n">${done[i] ? '✓' : i + 1}</span>${esc(step.label)}</li>`
  }).join('')
}

function renderChips() {
  const s = sessionState || {}
  if (els.lenses) {
    const lenses = s.lenses || []
    els.lenses.innerHTML = lenses.length
      ? lenses.map((l) => `<button data-say="Switch to ${esc(String(l).replace(/_/g, ' '))} view" class="${s.lens === l ? 'on' : ''}">${esc(String(l).replace(/_/g, ' '))}</button>`).join('')
      : '<span class="empty">Available lenses appear after a session starts.</span>'
  }
  if (els.rituals) {
    const rituals = appConfig?.rituals || []
    els.rituals.innerHTML = rituals.length
      ? rituals.map((r) => `<button class="item" data-say="Start the ${esc(r.title)} ritual"><span class="t"><span>${esc(r.title)}</span><span class="empty">${esc(r.role || '')}${r.learned ? ' · learned' : ''}</span></span><span class="w">${esc(r.description || '')} · ${esc(r.steps)} steps</span></button>`).join('')
      : '<span class="empty">No ritual files loaded.</span>'
  }
  if (els.products) {
    const products = s.products || []
    els.products.innerHTML = products.length
      ? products.map((p) => `<button data-say="Switch to ${esc(p)}">${esc(p)}</button>`).join('')
      : '<span class="empty">Products appear after a session starts.</span>'
  }
}

function renderState(state) {
  if (state) sessionState = state
  renderStatus()
  renderCrumbs()
  renderCtx()
  renderRitual()
  renderChips()
}

// ---------- voice ----------
function handleVoiceEvent(msg) {
  switch (msg.type) {
    case 'ready':
      voiceConnected = true
      setMode('listening')
      break
    case 'transcript': {
      if (msg.text) {
        setUserCaption(msg.text, { pin: !msg.final })
        if (msg.final) setMode('thinking')
      }
      break
    }
    case 'assistant': {
      const result = msg.result || msg
      showResult(result)
      break
    }
    case 'speaking':
      if (voiceConnected) setMode(msg.active ? 'speaking' : 'listening')
      break
    case 'interrupt':
      voice?.stopPlayback()
      stopSaying()
      break
    case 'tts_error':
    case 'error':
      toast(msg.message || 'Voice error')
      break
    case 'voice_disconnected':
      voiceConnected = false
      setMode('idle')
      break
    default:
      break
  }
}

async function startVoice() {
  if (!sessionId) return toast('Start a session first')
  if (voiceConnected || voice?.isConnected) return
  if (!navigator.mediaDevices?.getUserMedia) return toast('This browser does not expose microphone capture (needs https or localhost)')
  setMode('thinking', 'Connecting voice…')
  els.talkBtn.disabled = true
  try {
    voice = new VoiceClient({ onEvent: handleVoiceEvent })
    voice.muted = !els.ttsToggle.checked
    await voice.connect(sessionId, { voiceUrl: voiceConfig.voiceUrl })
    voiceConnected = true
    setMode('listening')
  } catch (err) {
    voiceConnected = false
    setMode('idle')
    toast(err.message || 'Could not start voice', 6000)
  } finally {
    els.talkBtn.disabled = false
  }
}

function stopVoice() {
  voice?.disconnect()
  voice = null
  voiceConnected = false
  setMode('idle')
}

// ---------- session ----------
/** Speak the greeting through the speech service's preview TTS; best effort. */
async function speakGreeting(text) {
  if (!text || !els.ttsToggle.checked) return
  try {
    const res = await fetch('/api/settings/voice/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    })
    if (!res.ok) return
    const url = URL.createObjectURL(await res.blob())
    try {
      await new Promise((resolve) => {
        const audio = new Audio(url)
        audio.onended = resolve
        audio.onerror = resolve
        audio.play().catch(resolve)
        setTimeout(resolve, 20000)
      })
    } finally {
      URL.revokeObjectURL(url)
    }
  } catch {
    /* speech service unavailable — greet in text only */
  }
}

async function startSession() {
  const userId = APP_MODE === 'calvin' ? (appConfig?.users?.[0]?.id || 'api-key') : els.userSelect?.value
  if (!userId) return toast(APP_MODE === 'calvin' ? 'Configure your CodePlans account in Settings first' : 'Pick a demo user first')
  els.startBtn.disabled = true
  try {
    if (voiceConnected) stopVoice()
    seenIntents = new Set()
    foremanCardActive = false
    lastQueueRows = []
    if (els.trace) els.trace.innerHTML = '<span class="empty">None yet this session.</span>'
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || null
    const res = await api('/api/session', { userId, timeZone })
    sessionId = res.sessionId
    renderState(res.state)
    els.connDot.classList.add('on')
    els.resetBtn.disabled = false
    els.talkBtn.disabled = false
    els.textInput.disabled = false
    els.sendBtn.disabled = false
    const greeting = res.greeting || `Session started as ${res.user.name}.`
    setUserCaption('')
    renderCard({ type: 'generic', kindLabel: 'Session', title: `Hello, ${res.user.name.split(' ')[0]}`, meta: 'Ready', body: 'Ask “what needs me”, “what’s waiting for review”, or name a spec to review.' })
    els.textInput.focus()
    if (spokenOn()) {
      setMode('speaking')
      say(greeting)
      await speakGreeting(greeting)
      startVoice()
    } else {
      setMode('idle')
      say(greeting, { instant: true })
    }
  } catch (err) {
    toast(`Could not start session: ${err.message}`, 5000)
  } finally {
    els.startBtn.disabled = false
  }
}

/** Clear everything the previous session showed: captions, card, trace, queue, suggestions. */
function clearSessionUi() {
  if (sayTimer) {
    clearInterval(sayTimer)
    sayTimer = null
  }
  seenIntents = new Set()
  lastQueueRows = []
  setUserCaption('')
  if (els.says) els.says.innerHTML = ''
  if (els.trace) els.trace.innerHTML = '<span class="empty">None yet this session.</span>'
  foremanCardActive = false
  if (els.sugg) els.sugg.innerHTML = '<span class="empty">Start a session to see suggestions.</span>'
  if (els.queueHead) els.queueHead.textContent = 'This pass'
  if (els.queue) els.queue.innerHTML = '<span class="empty">Ask “what needs me” or “what’s waiting for review”.</span>'
  if (els.cardIn) els.cardIn.innerHTML = ''
  els.stage?.classList.remove('hasCard')
  if (els.pivotTag) {
    els.pivotTag.textContent = ''
    els.pivotTag.classList.remove('on')
  }
  sessionState = null
  setMode('idle')
}

async function resetSession() {
  if (!sessionId) return
  try {
    if (voiceConnected) stopVoice()
    const res = await api('/api/reset', { sessionId })
    clearSessionUi()
    renderState(res.state)
    els.textInput.focus()
    toast('Session reset')
  } catch (err) {
    toast(err.message)
  }
}

function showResult(result) {
  if (!result) return
  foremanCardActive = false
  if (result.intent) seenIntents.add(result.intent)
  lastCard = result.card || null
  renderTrace(result.actions || result.toolCalls || [])
  if (result.state) renderState(result.state)
  if (cardOn()) {
    renderCard(result.card)
    renderQueue(result.card)
  } else {
    els.cardIn && (els.cardIn.innerHTML = '')
    els.stage?.classList.remove('hasCard')
  }
  renderSuggestions(result.suggestions)
  const spoken = result.spoken ?? result.speech ?? ''
  const reply = result.reply ?? spoken
  if (result.pending) {
    setMode('confirm')
    say(spoken || reply, { instant: true })
    return
  }
  if (result.toolCalls?.length || result.actions?.length) {
    ringSegments = (result.actions || result.toolCalls).length
    if (spokenOn()) setMode('tool')
  } else if (spokenOn()) {
    setMode('speaking')
  } else {
    setMode('idle')
  }
  if (spokenOn()) say(spoken || reply)
  else say(reply || spoken, { instant: true })
}

/**
 * Send one turn to the engine. modality is 'text' (composer), 'card' (a card
 * button, choice, suggestion or queue row — with the actionId it answered) or
 * 'voice' (handled by the speech service).
 */
async function sendUtterance(text, { modality = 'text', actionId = null } = {}) {
  const utterance = String(text ?? '').trim()
  if (!utterance || !sessionId || busy) return
  busy = true
  setUserCaption(utterance)
  if (modality === 'text') {
    els.textInput.value = ''
    autoGrow()
  }
  setMode('thinking')
  try {
    // Stream the turn: a short acknowledgement arrives while tools run, then the result.
    const res = await fetch('/api/turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, modality, text: utterance, ...(actionId ? { actionId } : {}), stream: true }),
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
            setMode('tool', msg.text)
            if (spokenOn() && voiceConnected) say(msg.text, { instant: true })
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
    showResult(result)
  } catch (err) {
    if (cardOn()) renderCard({ type: 'generic', kindLabel: 'Error', title: 'Something went wrong', meta: '', body: err.message })
    say(`Error: ${err.message}`, { instant: true })
  } finally {
    busy = false
    els.textInput.focus()
  }
}

// ---------- proactive foreman ----------
// Poll for a queued foreman event and claim it only when the session is quiet:
// never mid-turn, during a decision read-back, or while another offer/card is
// waiting. Claiming registers the offer on the orchestrator; the user's Yes,
// No or Snooze then goes through the normal /api/turn path.
function foremanBlocked() {
  if (!sessionId || busy || foremanCardActive) return true
  if (els.textInput?.disabled) return true
  if (sessionState?.pendingConfirmation || sessionState?.foremanOffer) return true
  return false
}

function showForemanOffer({ offer, card }) {
  foremanCardActive = true
  lastCard = card || null
  if (cardOn()) {
    renderCard(card)
    renderQueue(card)
  }
  renderSuggestions([])
  const spoken = offer?.speak || offer?.question || ''
  if (spokenOn()) {
    setMode('speaking')
    say(spoken)
    // Speak it through the speech service when voice is on (best effort).
    speakGreeting(spoken)
  } else {
    setMode('idle')
    say(spoken, { instant: true })
  }
}

async function pollForeman() {
  if (foremanBlocked()) return
  try {
    const pending = await api(`/api/foreman/pending?sessionId=${encodeURIComponent(sessionId)}`)
    if (!pending?.pending || foremanBlocked()) return
    const claimed = await api('/api/foreman/claim', { sessionId }, 'POST')
    if (claimed?.offer) showForemanOffer(claimed)
  } catch {
    /* the foreman poll is best effort */
  }
}

/** Grow the multiline composer to fit pasted text (up to its max height). */
function autoGrow() {
  const el = els.textInput
  if (!el || el.tagName !== 'TEXTAREA') return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 140)}px`
}

// ---------- config / wiring ----------
function applyConfig(cfg) {
  voiceConfig = { voiceUrl: cfg.voiceUrl || null }
  inferenceConfig = cfg.inference || inferenceConfig
  voiceSettings = cfg.voice || voiceSettings
  renderStatus()
  if (APP_MODE === 'calvin') {
    if (els.userSelect) {
      els.userSelect.hidden = true
      els.userSelect.closest('label')?.setAttribute('hidden', '')
    }
    els.startBtn.disabled = Boolean(cfg.needsSetup || !cfg.users?.length)
  } else if (els.userSelect) {
    els.userSelect.innerHTML = ''
    for (const u of cfg.users || []) {
      const opt = document.createElement('option')
      opt.value = u.id
      opt.textContent = `${u.name}${u.role ? ' — ' + u.role : ''}`
      els.userSelect.appendChild(opt)
    }
    if (!cfg.users?.length) {
      els.userSelect.innerHTML = '<option value="">No demo keys found</option>'
      els.startBtn.disabled = true
      toast('No demo API keys found — set CODEPLANS_KEYS_FILE or mint keys in codeplans-local', 6000)
    }
  }
}

async function init() {
  setMode('idle')
  startRing()
  renderRitual()
  try {
    appConfig = await api('/api/config')
    applyConfig(appConfig)
  } catch (err) {
    toast(`Config failed: ${err.message}`)
  }

  settingsUi = createSettingsUi({
    api,
    toast,
    onSettingsChanged: async () => {
      try {
        appConfig = await api('/api/config')
        applyConfig(appConfig)
      } catch (err) {
        toast(`Config refresh failed: ${err.message}`)
      }
    },
  })
  window.calvinOpenSettings = () => settingsUi.openSettings()
  window.calvinOpenWizard = () => settingsUi.openWizard()
  if (APP_MODE === 'calvin' && appConfig?.needsSetup) {
    settingsUi.maybeAutoWizard()
  }

  // Proactive foreman poll: only claims an event when the session is quiet.
  setInterval(pollForeman, 3000)

  els.settingsBtn?.addEventListener('click', () => settingsUi.openSettings())
  els.talkBtn.addEventListener('click', () => {
    if (voiceConnected || voice?.isConnected) stopVoice()
    else startVoice()
  })
  els.startBtn.addEventListener('click', startSession)
  els.resetBtn.addEventListener('click', resetSession)
  els.ttsToggle.addEventListener('change', () => {
    if (voice) {
      voice.muted = !els.ttsToggle.checked
      if (voice.muted) voice.stopPlayback()
    }
  })
  els.textForm.addEventListener('submit', (e) => {
    e.preventDefault()
    sendUtterance(els.textInput.value, { modality: 'text' })
  })
  els.textInput.addEventListener('input', autoGrow)
  // Enter sends; Shift+Enter inserts a newline (paste-safe multiline composer).
  els.textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendUtterance(els.textInput.value, { modality: 'text' })
    }
  })
  els.cardToggle?.addEventListener('change', () => {
    if (cardOn()) {
      renderCard(lastCard)
      renderQueue(lastCard)
    } else {
      els.cardIn && (els.cardIn.innerHTML = '')
      els.stage?.classList.remove('hasCard')
    }
  })

  // Click delegation: suggestions, chips, queue rows, card buttons. Every click
  // is a 'card' turn carrying the same canonical utterance plus its actionId.
  document.addEventListener('click', (e) => {
    const sayBtn = e.target.closest('[data-say]')
    if (sayBtn) {
      sendUtterance(sayBtn.dataset.say, { modality: 'card', actionId: sayBtn.dataset.action || `say:${sayBtn.dataset.say}` })
      return
    }
    const queueEl = e.target.closest('[data-queue]')
    if (queueEl) {
      const idx = Number(queueEl.dataset.queue)
      const row = lastQueueRows[idx]
      if (row?.title) sendUtterance(`Tell me about ${row.title}`, { modality: 'card', actionId: `queue:${idx}` })
      return
    }
    const tab = e.target.closest('[data-tab]')
    if (tab) {
      document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b === tab)))
      const next = tab.dataset.tab === 'next'
      $('panelNext').hidden = !next
      $('panelJump').hidden = next
    }
  })

  // Keyboard: Space toggles voice (when not typing); Esc barges in.
  document.addEventListener('keydown', (e) => {
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
    if (e.code === 'Space' && !typing && sessionId) {
      e.preventDefault()
      if (voiceConnected || voice?.isConnected) stopVoice()
      else startVoice()
    }
    if (e.key === 'Escape' && voice) {
      voice.stopPlayback()
      stopSaying()
      if (voiceConnected) setMode('listening')
    }
  })

  // Desktop shell bridge: menu / CmdOrCtrl+Shift+V toggles voice.
  if (window.codeplansDesktop?.onToggleVoice) {
    window.codeplansDesktop.onToggleVoice(() => {
      if (voiceConnected || voice?.isConnected) stopVoice()
      else startVoice()
    })
  }
}

init()
