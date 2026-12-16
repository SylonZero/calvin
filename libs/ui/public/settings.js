/* Settings + first-run setup wizard for Jarvis.
 *
 * Builds the Settings modal (Account, Inference, Voice & language) and the
 * first-run wizard (Welcome & account → Inference → Voice & language → Done)
 * entirely in DOM, so apps only need the #settingsBtn hook in their markup.
 * Inference and voice sections register themselves via registerSection() so
 * this module stays the wizard shell + account step.
 */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

export function createSettingsUi({ api, toast = () => {}, onSettingsChanged = () => {} }) {
  /** @type {{ id: string, title: string, render: (el: HTMLElement, ctx: object) => void }[]} */
  const sections = []
  let settings = null
  let testState = { status: 'idle', identity: null, error: null }

  const root = document.createElement('div')
  root.className = 'modal-overlay'
  root.hidden = true
  root.innerHTML = `
    <div class="modal settings-modal" role="dialog" aria-modal="true" aria-labelledby="settingsTitle">
      <div class="modal-head">
        <h2 id="settingsTitle">Settings</h2>
        <button class="btn icon-btn" data-close aria-label="Close settings">✕</button>
      </div>
      <div class="modal-body" id="settingsBody"></div>
      <div class="modal-foot">
        <button class="btn" id="runWizardBtn">Run setup wizard</button>
        <button class="btn primary" data-close>Close</button>
      </div>
    </div>`
  document.body.appendChild(root)

  const wizard = document.createElement('div')
  wizard.className = 'modal-overlay'
  wizard.hidden = true
  wizard.innerHTML = `
    <div class="modal wizard-modal" role="dialog" aria-modal="true" aria-labelledby="wizardTitle">
      <div class="modal-head">
        <div>
          <p class="eyebrow" id="wizardStepLabel">Step 1 of 4</p>
          <h2 id="wizardTitle">Welcome to Jarvis</h2>
        </div>
        <button class="btn icon-btn" data-wizard-close aria-label="Close setup">✕</button>
      </div>
      <div class="modal-body" id="wizardBody"></div>
      <div class="modal-foot" id="wizardFoot"></div>
    </div>`
  document.body.appendChild(wizard)

  async function refresh() {
    try {
      settings = await api('/api/settings')
    } catch (err) {
      toast(`Could not load settings: ${err.message}`)
    }
    return settings
  }

  // ---------- Account form (shared by Settings and the wizard) ----------
  function accountFormHtml(prefix = 'acc') {
    const a = settings?.account || {}
    return `
      <div class="form-grid">
        <label for="${prefix}Url">CodePlans URL
          <input id="${prefix}Url" type="url" autocomplete="off" placeholder="https://codeplans.example.com" value="${esc(a.url || '')}" />
        </label>
        <label for="${prefix}Key">API key
          <span class="key-row">
            <input id="${prefix}Key" type="password" autocomplete="off" placeholder="cpk_… (Settings → API Keys in CodePlans)" value="" />
            <button type="button" class="btn" id="${prefix}Reveal" aria-label="Show API key">Show</button>
          </span>
          <small class="hint">${a.hasApiKey ? 'A key is saved. Leave blank to keep it.' : 'Create a key in CodePlans under Settings → API Keys.'}</small>
        </label>
        <div class="form-row">
          <label for="${prefix}Name">Display name <small class="hint">(optional)</small>
            <input id="${prefix}Name" type="text" autocomplete="off" placeholder="Defaults to your CodePlans name" value="${esc(a.name || '')}" />
          </label>
          <label for="${prefix}Email">Email <small class="hint">(optional)</small>
            <input id="${prefix}Email" type="email" autocomplete="off" placeholder="you@example.com" value="${esc(a.email || '')}" />
          </label>
        </div>
      </div>
      <div class="account-actions">
        <button type="button" class="btn" id="${prefix}Test">Test connection</button>
        <span class="test-result" id="${prefix}Result" aria-live="polite"></span>
      </div>`
  }

  function wireAccountForm(container, prefix, { onChange } = {}) {
    const url = container.querySelector(`#${prefix}Url`)
    const key = container.querySelector(`#${prefix}Key`)
    const name = container.querySelector(`#${prefix}Name`)
    const email = container.querySelector(`#${prefix}Email`)
    const reveal = container.querySelector(`#${prefix}Reveal`)
    const testBtn = container.querySelector(`#${prefix}Test`)
    const result = container.querySelector(`#${prefix}Result`)
    const values = () => ({
      url: url.value.trim(),
      apiKey: key.value.trim(),
      name: name.value.trim(),
      email: email.value.trim(),
    })
    const setResult = (state) => {
      if (state.status === 'ok') {
        const id = state.identity
        result.className = 'test-result ok'
        result.textContent = `✓ Connected as ${id.name}${id.email ? ` <${id.email}>` : ''}${id.org ? ` · ${id.org}` : ''}`
      } else if (state.status === 'error') {
        result.className = 'test-result error'
        result.textContent = `✗ ${state.error}`
      } else if (state.status === 'testing') {
        result.className = 'test-result'
        result.textContent = 'Testing…'
      } else {
        result.className = 'test-result'
        result.textContent = ''
      }
      onChange?.(state)
    }
    reveal.addEventListener('click', () => {
      const showing = key.type === 'text'
      key.type = showing ? 'password' : 'text'
      reveal.textContent = showing ? 'Show' : 'Hide'
      reveal.setAttribute('aria-label', showing ? 'Show API key' : 'Hide API key')
    })
    testBtn.addEventListener('click', async () => {
      const v = values()
      setResult({ status: 'testing' })
      testBtn.disabled = true
      try {
        const res = await api('/api/settings/account/test', v)
        if (res.ok) setResult({ status: 'ok', identity: res.identity })
        else setResult({ status: 'error', error: res.error?.message || 'Connection failed' })
      } catch (err) {
        setResult({ status: 'error', error: err.message })
      } finally {
        testBtn.disabled = false
      }
    })
    return { values, setResult }
  }

  async function saveAccount(values, { requireKey = false } = {}) {
    const body = { url: values.url, name: values.name, email: values.email }
    if (values.apiKey) body.apiKey = values.apiKey
    if (requireKey && !values.apiKey && !settings?.account?.hasApiKey) {
      toast('Enter your CodePlans API key')
      return { ok: false }
    }
    try {
      const res = await api('/api/settings/account', body, 'PUT')
      if (!res.ok) {
        toast(res.error?.message || 'Could not save account')
        return res
      }
      await refresh()
      await onSettingsChanged(settings)
      toast(res.reachable ? `Connected as ${res.identity?.name || 'CodePlans user'}` : 'Saved — but the connection test did not pass yet')
      return res
    } catch (err) {
      toast(err.message)
      return { ok: false, error: { message: err.message } }
    }
  }

  // ---------- Settings modal ----------
  function renderSettings() {
    const body = root.querySelector('#settingsBody')
    body.innerHTML = ''

    // Account
    const account = document.createElement('section')
    account.className = 'settings-section'
    account.innerHTML = `
      <h3>CodePlans account</h3>
      ${accountFormHtml('acc')}
      <div class="section-actions">
        <button type="button" class="btn primary" id="accSave">Save account</button>
        <button type="button" class="btn" id="accSignout">Sign out</button>
      </div>`
    body.appendChild(account)
    const form = wireAccountForm(account, 'acc')
    account.querySelector('#accSave').addEventListener('click', async () => {
      const res = await saveAccount(form.values(), { requireKey: true })
      if (res.ok) form.setResult(res.reachable ? { status: 'ok', identity: res.identity } : { status: 'error', error: res.warning?.message || 'Not reachable' })
    })
    account.querySelector('#accSignout').addEventListener('click', async () => {
      try {
        await api('/api/settings/account/signout', {}, 'POST')
        await refresh()
        await onSettingsChanged(settings)
        form.setResult({ status: 'idle' })
        toast('Signed out — the API key was cleared')
        renderSettings()
      } catch (err) {
        toast(err.message)
      }
    })

    // Registered sections (inference, voice) or placeholders
    const registered = new Set()
    for (const section of sections) {
      registered.add(section.id)
      const el = document.createElement('section')
      el.className = 'settings-section'
      el.dataset.section = section.id
      body.appendChild(el)
      section.render(el, { settings, refresh, api, toast, onSettingsChanged: async () => { await refresh(); await onSettingsChanged(settings) } })
    }
    for (const [id, title, note] of [
      ['inference', 'Inference', 'Optional local inference provider and model — available in the next iteration.'],
      ['voice', 'Voice & language', 'Text-to-speech voice, speed and language — available in the next iteration.'],
    ]) {
      if (registered.has(id)) continue
      const el = document.createElement('section')
      el.className = 'settings-section'
      el.innerHTML = `<h3>${esc(title)}</h3><p class="hint">${esc(note)}</p>`
      body.appendChild(el)
    }
  }

  async function openSettings() {
    await refresh()
    renderSettings()
    root.hidden = false
    root.querySelector('[data-close]')?.focus()
  }
  function closeSettings() {
    root.hidden = true
  }
  root.addEventListener('click', (e) => {
    if (e.target === root || e.target.closest('[data-close]')) closeSettings()
  })
  root.querySelector('#runWizardBtn').addEventListener('click', () => {
    closeSettings()
    openWizard()
  })

  // ---------- First-run wizard ----------
  const WIZARD_STEPS = [
    { id: 'welcome', title: 'Welcome to Jarvis' },
    { id: 'inference', title: 'Inference' },
    { id: 'voice', title: 'Voice & language' },
    { id: 'done', title: 'You are all set' },
  ]
  let wizardIndex = 0
  let wizardAccountState = { status: 'idle' }
  let wizardSkippedTest = false

  function renderWizard() {
    const step = WIZARD_STEPS[wizardIndex]
    wizard.querySelector('#wizardStepLabel').textContent = `Step ${wizardIndex + 1} of ${WIZARD_STEPS.length}`
    wizard.querySelector('#wizardTitle').textContent = step.title
    const body = wizard.querySelector('#wizardBody')
    const foot = wizard.querySelector('#wizardFoot')
    body.innerHTML = ''
    foot.innerHTML = ''

    if (step.id === 'welcome') {
      body.innerHTML = `
        <p class="summary">Connect Jarvis to your CodePlans account. Jarvis uses your own API key — every action runs with your permissions and audit identity.</p>
        ${accountFormHtml('wiz')}
        <p class="hint" id="wizSkipNote" hidden>You chose to continue without a successful connection test. You can test again any time in Settings.</p>`
      const form = wireAccountForm(body, 'wiz', {
        onChange: (state) => {
          wizardAccountState = state
          updateWizardFoot()
        },
      })
      wizard._wizForm = form
      foot.innerHTML = `
        <button class="btn" id="wizSkipTest">Skip testing and continue</button>
        <button class="btn primary" id="wizNext">Next</button>`
      foot.querySelector('#wizSkipTest').addEventListener('click', async () => {
        wizardSkippedTest = true
        body.querySelector('#wizSkipNote').hidden = false
        const v = wizard._wizForm.values()
        if (v.url && (v.apiKey || settings?.account?.hasApiKey)) await saveAccount(v, { requireKey: true })
        wizardIndex++
        renderWizard()
      })
      foot.querySelector('#wizNext').addEventListener('click', async () => {
        const res = await saveAccount(wizard._wizForm.values(), { requireKey: true })
        if (res.ok) {
          wizardAccountState = res.reachable ? { status: 'ok', identity: res.identity } : { status: 'error', error: res.warning?.message }
          if (res.reachable) {
            wizardIndex++
            renderWizard()
          } else {
            wizard._wizForm.setResult({ status: 'error', error: res.warning?.message || 'Connection test did not pass' })
            body.querySelector('#wizSkipNote').hidden = false
          }
        }
      })
    } else if (step.id === 'inference') {
      const section = sections.find((s) => s.id === 'inference')
      if (section) section.render(body, { settings, refresh, api, toast, onSettingsChanged: async () => { await refresh(); await onSettingsChanged(settings) }, wizard: true })
      else body.innerHTML = '<p class="summary">Optional local inference lets Jarvis understand free-form requests and phrase replies naturally. You can configure it later in Settings.</p>'
      foot.innerHTML = `
        <button class="btn" id="wizBack">Back</button>
        <button class="btn" id="wizSkip">Skip for now</button>
        <button class="btn primary" id="wizNext">Next</button>`
      foot.querySelector('#wizBack').addEventListener('click', () => { wizardIndex--; renderWizard() })
      foot.querySelector('#wizSkip').addEventListener('click', () => { wizardIndex++; renderWizard() })
      foot.querySelector('#wizNext').addEventListener('click', () => { wizardIndex++; renderWizard() })
    } else if (step.id === 'voice') {
      const section = sections.find((s) => s.id === 'voice')
      if (section) section.render(body, { settings, refresh, api, toast, onSettingsChanged: async () => { await refresh(); await onSettingsChanged(settings) }, wizard: true })
      else body.innerHTML = '<p class="summary">Choose the voice Jarvis speaks with. You can configure it later in Settings.</p>'
      foot.innerHTML = `
        <button class="btn" id="wizBack">Back</button>
        <button class="btn" id="wizSkip">Skip for now</button>
        <button class="btn primary" id="wizNext">Next</button>`
      foot.querySelector('#wizBack').addEventListener('click', () => { wizardIndex--; renderWizard() })
      foot.querySelector('#wizSkip').addEventListener('click', () => { wizardIndex++; renderWizard() })
      foot.querySelector('#wizNext').addEventListener('click', () => { wizardIndex++; renderWizard() })
    } else {
      const s = settings || {}
      body.innerHTML = `
        <p class="summary">Jarvis is ready.</p>
        <ul class="summary-list">
          <li><strong>CodePlans:</strong> ${esc(s.account?.url || s.account?.mcpUrl || 'not connected')}${s.account?.name ? ` — ${esc(s.account.name)}` : ''}</li>
          <li><strong>Inference:</strong> ${s.inference?.enabled ? `${esc(s.inference.provider)} · ${esc(s.inference.model)}` : 'off (deterministic router)'}</li>
          <li><strong>Voice:</strong> ${esc(s.voice?.voice || 'af_heart')} · speed ${esc(s.voice?.speed ?? 1)} · ${esc(s.voice?.language || 'en')}</li>
        </ul>`
      foot.innerHTML = `<button class="btn" id="wizBack">Back</button><button class="btn primary" id="wizFinish">Start using Jarvis</button>`
      foot.querySelector('#wizFinish').addEventListener('click', async () => {
        closeWizard()
        await refresh()
        await onSettingsChanged(settings)
      })
      foot.querySelector('#wizBack').addEventListener('click', () => { wizardIndex--; renderWizard() })
    }
  }

  function updateWizardFoot() {
    const step = WIZARD_STEPS[wizardIndex]
    if (step?.id !== 'welcome') return
    const next = wizard.querySelector('#wizNext') || wizard.querySelector('#wizNext')
    if (!next) return
    next.disabled = !(wizardAccountState.status === 'ok' || wizardSkippedTest)
  }

  async function openWizard({ startAt = 0 } = {}) {
    await refresh()
    wizardIndex = startAt
    wizardAccountState = { status: 'idle' }
    wizardSkippedTest = false
    renderWizard()
    updateWizardFoot()
    wizard.hidden = false
  }
  function closeWizard() {
    wizard.hidden = true
  }
  wizard.addEventListener('click', (e) => {
    if (e.target === wizard || e.target.closest('[data-wizard-close]')) closeWizard()
  })

  return {
    registerSection(section) {
      sections.push(section)
    },
    openSettings,
    closeSettings,
    openWizard,
    closeWizard,
    async maybeAutoWizard() {
      const s = await refresh()
      if (s && s.needsSetup) {
        await openWizard()
        return true
      }
      return false
    },
    getSettings: () => settings,
  }
}
