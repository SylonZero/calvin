/* CodePlans Voice Assistant — browser front-end.
 *
 * Voice: microphone audio is streamed to the Pipecat speech service (Silero VAD
 * + Smart Turn + local STT + Kokoro TTS) over WebSocket (see voice-client.js).
 * Text: the input box and quick-phrase chips call the Node orchestrator over HTTP.
 */

import { VoiceClient } from '/voice-client.js'
import { createSettingsUi } from '/settings.js'

const $ = (id) => document.getElementById(id)

// 'jarvis-mvp' (demo harness: demo keys + user picker) or 'jarvis' (product app)
const APP_MODE = document.body.dataset.app || 'jarvis-mvp'

let sessionId = null
let busy = false
let voice = null
let voiceConnected = false
let voiceConfig = { voiceUrl: null }
let inferenceConfig = { enabled: false, model: null }
let voiceSettings = { voice: 'af_heart', speed: 1.0, label: '' }
let appConfig = null
let settingsUi = null
let lastToolCalls = []

const els = {
  connDot: $('connDot'),
  mcpUrl: $('mcpUrl'),
  userSelect: $('userSelect'),
  startBtn: $('startBtn'),
  resetBtn: $('resetBtn'),
  settingsBtn: $('settingsBtn'),
  transcript: $('transcript'),
  toollog: $('toollog'),
  talkBtn: $('talkBtn'),
  talkLabel: $('talkLabel'),
  textForm: $('textForm'),
  textInput: $('textInput'),
  sendBtn: $('sendBtn'),
  ttsToggle: $('ttsToggle'),
  toast: $('toast'),
  chips: $('chips'),
  ctxUser: $('ctxUser'),
  ctxLens: $('ctxLens'),
  ctxProduct: $('ctxProduct'),
  ctxAsset: $('ctxAsset'),
  ctxFocus: $('ctxFocus'),
  ctxInference: $('ctxInference'),
  ctxVoice: $('ctxVoice'),
  ctxPending: $('ctxPending'),
  ctxPendingWrap: $('ctxPendingWrap'),
}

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

// ---------- transcript rendering ----------
function clearEmptyState() {
  const empty = els.transcript.querySelector('.empty-state')
  if (empty) empty.remove()
}

function addUserMessage(text, { interim = false } = {}) {
  clearEmptyState()
  const row = document.createElement('div')
  row.className = 'msg user'
  if (interim) row.classList.add('interim')
  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  bubble.textContent = text
  row.appendChild(bubble)
  els.transcript.appendChild(row)
  scrollTranscript()
  return row
}

function addAssistantMessage(result) {
  clearEmptyState()
  const row = document.createElement('div')
  row.className = 'msg assistant'
  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  const speech = document.createElement('div')
  speech.className = 'speech'
  speech.textContent = result.speech
  bubble.appendChild(speech)

  if (result.pending) {
    const badge = document.createElement('div')
    badge.className = 'badge pending-badge'
    badge.textContent = 'Waiting for your yes / no'
    bubble.appendChild(badge)
  }

  const meta = document.createElement('div')
  meta.className = 'msg-meta'
  const intent = document.createElement('span')
  intent.className = 'intent'
  intent.textContent = result.intent || 'assistant'
  meta.appendChild(intent)
  if (result.toolCalls?.length) {
    const count = document.createElement('span')
    count.className = 'toolcount'
    count.textContent = `${result.toolCalls.length} tool call${result.toolCalls.length === 1 ? '' : 's'}`
    meta.appendChild(count)
  }
  if (result.inference?.used) {
    const badge = document.createElement('span')
    badge.className = 'inference-badge'
    badge.title = result.inference.model ? `Rewritten on-device by ${result.inference.model}` : 'Rewritten on-device'
    badge.textContent = 'local inference'
    meta.appendChild(badge)
  }
  bubble.appendChild(meta)

  if (result.detail) {
    const details = document.createElement('details')
    details.className = 'detail'
    const summary = document.createElement('summary')
    summary.textContent = 'Detail'
    const pre = document.createElement('pre')
    pre.textContent = result.detail
    details.appendChild(summary)
    details.appendChild(pre)
    bubble.appendChild(details)
  }

  if (result.toolCalls?.length) {
    const calls = document.createElement('div')
    calls.className = 'calls'
    for (const call of result.toolCalls) {
      const c = document.createElement('div')
      c.className = `call ${call.ok ? 'ok' : 'fail'}`
      c.innerHTML = `<span class="call-name">${escapeHtml(call.name)}</span> <span class="call-args">${escapeHtml(JSON.stringify(call.args))}</span> <span class="call-ms">${call.durationMs} ms</span> <span class="call-summary">${escapeHtml(call.summary || '')}</span>`
      calls.appendChild(c)
    }
    bubble.appendChild(calls)
  }

  row.appendChild(bubble)
  els.transcript.appendChild(row)
  scrollTranscript()
  updateToolLog(result.toolCalls || [])
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

function scrollTranscript() {
  els.transcript.scrollTop = els.transcript.scrollHeight
}

function updateToolLog(calls) {
  if (!calls.length) return
  if (els.toollog.querySelector('.muted')) els.toollog.innerHTML = ''
  for (const call of calls) {
    const div = document.createElement('div')
    div.className = `toollog-row ${call.ok ? 'ok' : 'fail'}`
    div.innerHTML = `<div class="tl-head"><span class="tl-name">${escapeHtml(call.name)}</span><span class="tl-ms">${call.durationMs} ms</span></div>
      <div class="tl-args">${escapeHtml(JSON.stringify(call.args))}</div>
      <div class="tl-summary">${escapeHtml(call.summary || '')}</div>`
    els.toollog.prepend(div)
  }
}

function renderVoice() {
  if (!els.ctxVoice) return
  const short = voiceSettings.label ? voiceSettings.label.split(' — ')[0] : voiceSettings.voice || 'af_heart'
  els.ctxVoice.textContent = `${short} · ${Number(voiceSettings.speed || 1).toFixed(2).replace(/0$/, '')}x`
}

function renderInference() {
  if (!els.ctxInference) return
  if (inferenceConfig.enabled) {
    const short = String(inferenceConfig.model || 'local').split('/').pop().replace(/-4bit$/i, '')
    const label = inferenceConfig.label || (inferenceConfig.provider === 'openai-compatible' ? 'OpenAI-compatible' : 'local')
    els.ctxInference.textContent = `${label} (${short})`
  } else {
    els.ctxInference.textContent = 'off'
  }
}

function renderState(state) {
  renderInference()
  renderVoice()
  if (!state) return
  els.ctxUser.textContent = state.user ? `${state.user.name}${state.user.role ? ' · ' + state.user.role : ''}` : '—'
  els.ctxLens.textContent = state.lens ? state.lens.replace(/_/g, ' ') + (state.lenses?.length ? ` (${state.lenses.join(', ')})` : '') : '—'
  els.ctxProduct.textContent = state.product ? state.product.name : '—'
  els.ctxAsset.textContent = state.asset ? state.asset.name : '—'
  els.ctxFocus.textContent = state.focus ? `${state.focus.title} v${state.focus.version}` : '—'
  if (state.pendingConfirmation) {
    els.ctxPendingWrap.hidden = false
    els.ctxPending.textContent = `${state.pendingConfirmation.decision.replace('_', ' ')} “${state.pendingConfirmation.title}” — say yes or no`
  } else {
    els.ctxPendingWrap.hidden = true
  }
}

function setTalkUi(mode) {
  // mode: 'idle' | 'listening' | 'speaking' | 'connecting'
  els.talkBtn.classList.toggle('listening', mode === 'listening')
  els.talkBtn.classList.toggle('speaking', mode === 'speaking')
  els.talkLabel.textContent =
    mode === 'connecting' ? 'Connecting…' : mode === 'listening' ? 'Listening… (tap to stop)' : mode === 'speaking' ? 'Speaking… (tap to stop)' : 'Start voice'
}

// ---------- voice (Pipecat over WebSocket) ----------
let interimRow = null

function handleVoiceEvent(msg) {
  switch (msg.type) {
    case 'ready':
      voiceConnected = true
      setTalkUi('listening')
      break
    case 'transcript': {
      // final or partial STT from the Pipecat pipeline
      if (interimRow) {
        interimRow.remove()
        interimRow = null
      }
      if (msg.text) {
        if (msg.final) addUserMessage(msg.text)
        else interimRow = addUserMessage(msg.text, { interim: true })
      }
      break
    }
    case 'assistant': {
      const result = msg.result || msg
      addAssistantMessage(result)
      if (result.state) renderState(result.state)
      break
    }
    case 'speaking':
      if (voiceConnected) setTalkUi(msg.active ? 'speaking' : 'listening')
      break
    case 'interrupt':
      voice?.stopPlayback()
      break
    case 'tts_error':
    case 'error':
      toast(msg.message || 'Voice error')
      break
    case 'voice_disconnected':
      voiceConnected = false
      setTalkUi('idle')
      break
    default:
      break
  }
}

async function startVoice() {
  if (!sessionId) return toast('Start a session first')
  if (voiceConnected || voice?.isConnected) return
  if (!navigator.mediaDevices?.getUserMedia) return toast('This browser does not expose microphone capture (needs https or localhost)')
  setTalkUi('connecting')
  els.talkBtn.disabled = true
  try {
    voice = new VoiceClient({ onEvent: handleVoiceEvent })
    voice.muted = !els.ttsToggle.checked
    await voice.connect(sessionId, { voiceUrl: voiceConfig.voiceUrl })
    voiceConnected = true
    setTalkUi('listening')
  } catch (err) {
    voiceConnected = false
    setTalkUi('idle')
    toast(err.message || 'Could not start voice', 6000)
  } finally {
    els.talkBtn.disabled = false
  }
}

function stopVoice() {
  if (interimRow) {
    interimRow.remove()
    interimRow = null
  }
  voice?.disconnect()
  voice = null
  voiceConnected = false
  setTalkUi('idle')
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
  const userId = APP_MODE === 'jarvis' ? (appConfig?.users?.[0]?.id || 'api-key') : els.userSelect.value
  if (!userId) return toast(APP_MODE === 'jarvis' ? 'Configure your CodePlans account in Settings first' : 'Pick a demo user first')
  els.startBtn.disabled = true
  try {
    if (voiceConnected) stopVoice()
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || null
    const res = await api('/api/session', { userId, timeZone })
    sessionId = res.sessionId
    els.transcript.innerHTML = ''
    els.toollog.innerHTML = '<span class="muted">No calls yet.</span>'
    renderState(res.state)
    els.connDot.classList.add('on')
    els.resetBtn.disabled = false
    els.talkBtn.disabled = false
    els.textInput.disabled = false
    els.sendBtn.disabled = false
    addAssistantMessage({
      speech: res.greeting || `Session started as ${res.user.name}.`,
      intent: 'greeting',
      toolCalls: [],
    })
    els.textInput.focus()
    // Greet aloud, then start listening (the user can stop it any time).
    await speakGreeting(res.greeting)
    startVoice()
  } catch (err) {
    toast(`Could not start session: ${err.message}`, 5000)
  } finally {
    els.startBtn.disabled = false
  }
}

async function resetSession() {
  if (!sessionId) return
  try {
    if (voiceConnected) stopVoice()
    const res = await api('/api/reset', { sessionId })
    renderState(res.state)
    toast('Session reset')
  } catch (err) {
    toast(err.message)
  }
}

async function sendUtterance(text) {
  const utterance = String(text || '').trim()
  if (!utterance || !sessionId || busy) return
  busy = true
  addUserMessage(utterance)
  els.textInput.value = ''
  try {
    const result = await api('/api/utterance', { sessionId, text: utterance })
    addAssistantMessage(result)
    renderState(result.state)
  } catch (err) {
    addAssistantMessage({ speech: `Error: ${err.message}`, intent: 'error', toolCalls: [] })
  } finally {
    busy = false
    els.textInput.focus()
  }
}

// ---------- wiring ----------
function applyConfig(cfg) {
  voiceConfig = { voiceUrl: cfg.voiceUrl || null }
  inferenceConfig = cfg.inference || inferenceConfig
  voiceSettings = cfg.voice || voiceSettings
  renderInference()
  renderVoice()
  els.mcpUrl.textContent = cfg.mcpUrl + (cfg.voiceUrl ? ` · voice ${cfg.voiceUrl}` : '')
  if (APP_MODE === 'jarvis') {
    // Product app: no demo-user picker. The session uses the configured account.
    if (els.userSelect) {
      els.userSelect.hidden = true
      els.userSelect.closest('label')?.setAttribute('hidden', '')
    }
    if (cfg.needsSetup || !cfg.users?.length) {
      els.startBtn.disabled = true
    } else {
      els.startBtn.disabled = false
    }
  } else {
    els.userSelect.innerHTML = ''
    for (const u of cfg.users) {
      const opt = document.createElement('option')
      opt.value = u.id
      opt.textContent = `${u.name}${u.role ? ' — ' + u.role : ''}`
      els.userSelect.appendChild(opt)
    }
    if (!cfg.users.length) {
      els.userSelect.innerHTML = '<option value="">No demo keys found</option>'
      els.startBtn.disabled = true
      toast('No demo API keys found — set CODEPLANS_KEYS_FILE or mint keys in codeplans-local', 6000)
    }
  }
}

async function init() {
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
  window.jarvisOpenSettings = () => settingsUi.openSettings()
  window.jarvisOpenWizard = () => settingsUi.openWizard()
  if (APP_MODE === 'jarvis' && appConfig?.needsSetup) {
    settingsUi.maybeAutoWizard()
  }

  els.settingsBtn?.addEventListener('click', () => {
    settingsUi.openSettings()
  })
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
    sendUtterance(els.textInput.value)
  })
  els.chips.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip')
    if (chip) sendUtterance(chip.dataset.text)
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
