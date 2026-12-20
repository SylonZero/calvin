/* Settings + first-run setup wizard for Calvin.
 *
 * Builds the Settings modal (Account, Inference, Voice & language) and the
 * first-run wizard (Welcome & account → Inference → Voice & language → Done)
 * entirely in DOM, so apps only need the #settingsBtn hook in their markup.
 * Inference and voice sections register themselves via registerSection() so
 * this module stays the wizard shell + account step.
 */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

/** Fallback registry list when the server config does not carry one. */
export const DEFAULT_REGISTRIES = [
  { id: 'codeplans', name: 'CodePlans', status: 'available', description: 'Specs, plans, reviews and decisions, with history.' },
  { id: 'github-folder', name: 'GitHub folder', status: 'soon', description: 'Specs as Markdown in a repo folder.' },
  { id: 'local-folder', name: 'Local folder', status: 'soon', description: 'Specs as Markdown on this machine.' },
  { id: 'notion', name: 'Notion', status: 'soon', description: 'Specs as Notion pages.' },
]

export const REGISTRY_COPY = 'Calvin keeps every spec, plan and decision in a spec registry. Pick one.'

/**
 * The registry picker: one card per spec registry from the server config.
 * Only an available registry is a selectable button; coming-soon cards are
 * disabled buttons with no action, no form and no waitlist (keyboard focus
 * skips them).
 */
export function registryCardsHtml(registries, { selected = 'codeplans', action = null, connected = false } = {}) {
  const list = Array.isArray(registries) && registries.length ? registries : DEFAULT_REGISTRIES
  const cards = list.map((r) => {
    const available = r.status === 'available'
    const on = available && r.id === selected
    // An available registry reads "Available" until it is connected, then "Connected".
    const badge = available ? (connected ? '<span class="badge on">Connected</span>' : '<span class="badge">Available</span>') : '<span class="badge soon">Coming soon</span>'
    const inner = `<span class="reg-top"><b>${esc(r.name || r.id)}</b>${badge}</span><span class="reg-d">${esc(r.description || '')}</span>`
    if (!available) return `<button type="button" class="registry-card soon" disabled aria-disabled="true" tabindex="-1">${inner}</button>`
    if (action) return `<button type="button" class="registry-card${on ? ' active' : ''}" role="radio" aria-checked="${on}" data-act="${esc(action)}" data-v="${esc(r.id)}">${inner}</button>`
    return `<div class="registry-card${on ? ' active' : ''}" role="radio" aria-checked="${on}" tabindex="${on ? '0' : '-1'}">${inner}</div>`
  })
  return `<div class="registry-cards" role="radiogroup" aria-label="Spec registry">${cards.join('')}</div>`
}

/** The registry's base URL for display: host[:port] only, never the MCP endpoint path. */
export function registryBaseUrl(account) {
  const raw = String(account?.url || account?.mcpUrl || '').trim()
  if (!raw) return ''
  try {
    return new URL(raw).host
  } catch {
    return raw.replace(/^https?:\/\//i, '').replace(/\/api\/mcp.*$/i, '').replace(/\/+$/, '')
  }
}

export function createSettingsUi({ api, toast = () => {}, onSettingsChanged = () => {}, openPanel = null }) {
  /** @type {{ id: string, title: string, render: (el: HTMLElement, ctx: object) => void }[]} */
  const sections = []
  let settings = null
  let testState = { status: 'idle', identity: null, error: null }
  // Settings: the CodePlans details show a "Connected" summary until Change is clicked.
  let accEditing = false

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
          <h2 id="wizardTitle">Welcome to Calvin</h2>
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
        <label for="${prefix}Key">Review key <small class="hint">(review scope — reads and review decisions)</small>
          <span class="key-row">
            <input id="${prefix}Key" type="password" autocomplete="off" placeholder="cpk_… (Settings → API Keys in CodePlans)" value="" />
            <button type="button" class="btn" id="${prefix}Reveal" aria-label="Show review key">Show</button>
          </span>
          <small class="hint">${a.hasApiKey ? 'A review key is saved. Leave blank to keep it.' : 'Create a key with review scope in CodePlans under Settings → API Keys.'}</small>
        </label>
        <label for="${prefix}WriteKey">Write key <small class="hint">(author scope — optional; for specs, plans, tasks, design notes)</small>
          <span class="key-row">
            <input id="${prefix}WriteKey" type="password" autocomplete="off" placeholder="cpk_… (author-scoped key)" value="" />
            <button type="button" class="btn" id="${prefix}WriteReveal" aria-label="Show write key">Show</button>
          </span>
          <small class="hint">${a.hasWriteApiKey ? 'An author key is saved. Leave blank to keep it.' : 'Author keys create and edit work but never delete, archive, activate or ship. Without it Calvin can read and decide, not write.'}</small>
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
    const writeKey = container.querySelector(`#${prefix}WriteKey`)
    const writeReveal = container.querySelector(`#${prefix}WriteReveal`)
    const name = container.querySelector(`#${prefix}Name`)
    const email = container.querySelector(`#${prefix}Email`)
    const reveal = container.querySelector(`#${prefix}Reveal`)
    const testBtn = container.querySelector(`#${prefix}Test`)
    const result = container.querySelector(`#${prefix}Result`)
    const values = () => ({
      url: url.value.trim(),
      apiKey: key.value.trim(),
      writeApiKey: writeKey ? writeKey.value.trim() : '',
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
      reveal.setAttribute('aria-label', showing ? 'Show review key' : 'Hide review key')
    })
    writeReveal?.addEventListener('click', () => {
      const showing = writeKey.type === 'text'
      writeKey.type = showing ? 'password' : 'text'
      writeReveal.textContent = showing ? 'Show' : 'Hide'
      writeReveal.setAttribute('aria-label', showing ? 'Show write key' : 'Hide write key')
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
    if (values.writeApiKey) body.writeApiKey = values.writeApiKey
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

    // Spec registry: CodePlans works today; the rest are coming soon.
    const account = document.createElement('section')
    account.className = 'settings-section'
    const registries = settings?.registries || DEFAULT_REGISTRIES
    const registryId = settings?.registry || 'codeplans'
    const connected = Boolean(settings?.account?.hasApiKey && (settings?.account?.mcpUrl || settings?.account?.url))
    const showForm = !connected || accEditing
    const baseUrl = registryBaseUrl(settings?.account)
    account.innerHTML = `
      <h3>Spec registry</h3>
      <p class="summary">${esc(REGISTRY_COPY)}</p>
      ${registryCardsHtml(registries, { selected: registryId, connected })}
      <div class="registry-details" data-registry="codeplans">
        <h4>CodePlans</h4>
        ${connected && !accEditing ? `<p class="registry-connected">Connected to CodePlans${baseUrl ? ` at ${esc(baseUrl)}` : ''}${settings?.account?.name ? ` as ${esc(settings.account.name)}` : ''}. <button type="button" class="btn ghost" id="accChange">Change</button></p>` : ''}
        ${showForm ? accountFormHtml('acc') : ''}
        <div class="account-actions">
          <button type="button" class="btn" id="accLocalCodePlans">Set up a local CodePlans for me</button>
          <span class="test-result" id="accLocalResult" aria-live="polite"></span>
        </div>
        <div class="section-actions">
          ${showForm ? '<button type="button" class="btn primary" id="accSave">Save account</button>' : ''}
          <button type="button" class="btn" id="accSignout">Sign out</button>
        </div>
      </div>`
    body.appendChild(account)
    const form = showForm ? wireAccountForm(account, 'acc') : null
    account.querySelector('#accChange')?.addEventListener('click', () => {
      accEditing = true
      renderSettings()
    })
    account.querySelector('#accSave')?.addEventListener('click', async () => {
      const res = await saveAccount(form.values(), { requireKey: true })
      if (res.ok) {
        accEditing = false
        form.setResult(res.reachable ? { status: 'ok', identity: res.identity } : { status: 'error', error: res.warning?.message || 'Not reachable' })
        renderSettings()
      }
    })
    account.querySelector('#accLocalCodePlans').addEventListener('click', async () => {
      const resultEl = account.querySelector('#accLocalResult')
      resultEl.className = 'test-result'
      resultEl.textContent = 'Downloading and starting local CodePlans…'
      try {
        const res = await api('/api/local-codeplans/setup', { projectName: 'My first project' }, 'POST')
        if (!res.ok) throw new Error(res.error || 'Local CodePlans setup failed')
        await saveAccount(
          { url: res.baseUrl, apiKey: res.reviewApiKey || res.apiKey, writeApiKey: res.authorApiKey || res.writeApiKey || '', name: settings?.account?.name || '', email: settings?.account?.email || '' },
          { requireKey: true },
        )
        accEditing = false
        toast('Local CodePlans is running and connected')
        renderSettings()
      } catch (err) {
        resultEl.className = 'test-result error'
        resultEl.textContent = `✗ ${err.message}`
      }
    })
    account.querySelector('#accSignout').addEventListener('click', async () => {
      try {
        await api('/api/settings/account/signout', {}, 'POST')
        await refresh()
        await onSettingsChanged(settings)
        accEditing = false
        form?.setResult({ status: 'idle' })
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
      section.render(el, { settings, refresh, api, toast, openPanel, onSettingsChanged: async () => { await refresh(); await onSettingsChanged(settings) } })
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
    { id: 'project', title: 'What are you building?' },
    { id: 'welcome', title: 'Spec registry' },
    { id: 'inference', title: 'Model' },
    { id: 'harness', title: 'Claude Code' },
    { id: 'voice', title: 'Voice (optional)' },
    { id: 'done', title: 'You are all set' },
  ]
  let wizardIndex = 0
  let wizardAccountState = { status: 'idle' }
  let wizardSkippedTest = false
  let wizardProject = { name: '', repoPath: '' }

  function renderWizard() {
    const step = WIZARD_STEPS[wizardIndex]
    wizard.querySelector('#wizardStepLabel').textContent = `Step ${wizardIndex + 1} of ${WIZARD_STEPS.length}`
    wizard.querySelector('#wizardTitle').textContent = step.title
    const body = wizard.querySelector('#wizardBody')
    const foot = wizard.querySelector('#wizardFoot')
    body.innerHTML = ''
    foot.innerHTML = ''

    if (step.id === 'project') {
      body.innerHTML = `
        <p class="summary">Tell Calvin what you are building and where the code lives. It keeps this project's registry product, code host and Claude Code sessions together.</p>
        <label for="wizProjectName">Project name
          <input id="wizProjectName" type="text" autocomplete="off" placeholder="e.g. My first app" value="${esc(wizardProject.name)}" />
        </label>
        <label for="wizRepoPath">Repository folder
          <input id="wizRepoPath" type="text" autocomplete="off" placeholder="/Users/you/code/my-app" value="${esc(wizardProject.repoPath)}" />
        </label>
        <p class="hint" id="wizProjectNote" hidden></p>`
      foot.innerHTML = `
        <button class="btn" id="wizSkip">Skip for now</button>
        <button class="btn primary" id="wizNext">Next</button>`
      foot.querySelector('#wizSkip').addEventListener('click', () => { wizardIndex++; renderWizard() })
      foot.querySelector('#wizNext').addEventListener('click', async () => {
        wizardProject = { name: body.querySelector('#wizProjectName').value.trim(), repoPath: body.querySelector('#wizRepoPath').value.trim() }
        if (!wizardProject.name) {
          const note = body.querySelector('#wizProjectNote')
          note.hidden = false
          note.textContent = 'Give the project a name to continue, or skip for now.'
          return
        }
        try {
          await api('/api/projects', { name: wizardProject.name, repoPath: wizardProject.repoPath })
        } catch (err) {
          const note = body.querySelector('#wizProjectNote')
          note.hidden = false
          note.textContent = err.message || 'Could not save the project'
          return
        }
        wizardIndex++
        renderWizard()
      })
    } else if (step.id === 'welcome') {
      body.innerHTML = `
        <p class="summary">${esc(REGISTRY_COPY)}</p>
        ${registryCardsHtml(settings?.registries || DEFAULT_REGISTRIES, { selected: settings?.registry || 'codeplans', connected: Boolean(settings?.account?.hasApiKey && (settings?.account?.mcpUrl || settings?.account?.url)) })}
        <p class="summary">Connect Calvin to a CodePlans you already have, or let Calvin set up a local CodePlans for you (no terminal). Calvin uses your own API key — every action runs with your permissions and audit identity.</p>
        <div class="account-actions" style="margin-bottom:12px">
          <button type="button" class="btn" id="wizLocalCodePlans">Set up a local CodePlans for me</button>
          <span class="test-result" id="wizLocalResult" aria-live="polite"></span>
        </div>
        ${accountFormHtml('wiz')}
        <p class="hint" id="wizSkipNote" hidden>You chose to continue without a successful connection test. You can test again any time in Settings.</p>`
      const form = wireAccountForm(body, 'wiz', {
        onChange: (state) => {
          wizardAccountState = state
          updateWizardFoot()
        },
      })
      wizard._wizForm = form
      body.querySelector('#wizLocalCodePlans').addEventListener('click', async () => {
        const resultEl = body.querySelector('#wizLocalResult')
        resultEl.className = 'test-result'
        resultEl.textContent = 'Downloading and starting local CodePlans…'
        try {
          const res = await api('/api/local-codeplans/setup', { projectName: wizardProject.name || 'My first project' }, 'POST')
          if (!res.ok) throw new Error(res.error || 'Local CodePlans setup failed')
          // The local instance mints a review key and an author-scoped write key.
          await saveAccount(
            { url: res.baseUrl, apiKey: res.reviewApiKey || res.apiKey, writeApiKey: res.authorApiKey || res.writeApiKey || '', name: settings?.account?.name || '', email: settings?.account?.email || '' },
            { requireKey: true },
          )
          resultEl.className = 'test-result ok'
          resultEl.textContent = '✓ Local CodePlans is running and connected'
          wizardAccountState = { status: 'ok' }
          wizardIndex++
          renderWizard()
        } catch (err) {
          resultEl.className = 'test-result error'
          resultEl.textContent = `✗ ${err.message}`
        }
      })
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
      else body.innerHTML = '<p class="summary">Optional local inference lets Calvin understand free-form requests and phrase replies naturally. You can configure it later in Settings.</p>'
      foot.innerHTML = `
        <button class="btn" id="wizBack">Back</button>
        <button class="btn" id="wizSkip">Skip for now</button>
        <button class="btn primary" id="wizNext">Next</button>`
      foot.querySelector('#wizBack').addEventListener('click', () => { wizardIndex--; renderWizard() })
      foot.querySelector('#wizSkip').addEventListener('click', () => { wizardIndex++; renderWizard() })
      foot.querySelector('#wizNext').addEventListener('click', () => { wizardIndex++; renderWizard() })
    } else if (step.id === 'harness') {
      body.innerHTML = `
        <p class="summary">Calvin can hand tasks to Claude Code and explain what it did. Checking for Claude Code…</p>
        <p class="hint" id="wizHarnessResult">…</p>`
      const resultEl = body.querySelector('#wizHarnessResult')
      api('/api/harness/detect').then((res) => {
        resultEl.textContent = res.detail || (res.available ? 'Claude Code is available' : 'Claude Code was not found')
      }).catch((err) => {
        resultEl.textContent = `Could not check for Claude Code: ${err.message}`
      })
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
      else body.innerHTML = '<p class="summary">Choose the voice Calvin speaks with. You can configure it later in Settings.</p>'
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
        <p class="summary">Calvin is ready.</p>
        <ul class="summary-list">
          <li><strong>Project:</strong> ${esc(wizardProject.name || 'not set')}${wizardProject.repoPath ? ` — ${esc(wizardProject.repoPath)}` : ''}</li>
          <li><strong>Spec registry:</strong> CodePlans${s.account?.url || s.account?.mcpUrl ? ` — ${esc(s.account.url || s.account.mcpUrl)}` : ' — not connected'}${s.account?.name ? ` (${esc(s.account.name)})` : ''}</li>
          <li><strong>Inference:</strong> ${s.inference?.enabled ? `${esc(s.inference.provider)} · ${esc(s.inference.model)}` : 'off (built-in replies only)'}</li>
          <li><strong>Voice:</strong> ${esc(s.voice?.voice || 'af_heart')} · speed ${esc(s.voice?.speed ?? 1)} · ${esc(s.voice?.language || 'en')}</li>
        </ul>`
      foot.innerHTML = `<button class="btn" id="wizBack">Back</button><button class="btn primary" id="wizFinish">Start using Calvin</button>`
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


  // ---------- Inference section (provider picker, probe, model picker, sample test) ----------
  const BUNDLED_MODELS = [
    { id: 'mlx-community/Qwen2.5-3B-Instruct-4bit', label: 'Qwen2.5 3B Instruct (4-bit) — default' },
    { id: 'mlx-community/Qwen2.5-7B-Instruct-4bit', label: 'Qwen2.5 7B Instruct (4-bit)' },
    { id: 'mlx-community/gemma-2-9b-it-4bit', label: 'Gemma 2 9B Instruct (4-bit)' },
    { id: 'mlx-community/gemma-4-12B-it-OptiQ-4bit', label: 'Gemma 4 12B Instruct (4-bit) — recommended for Claude Code' },
    { id: 'mlx-community/gemma-4-e2b-it-4bit', label: 'Gemma 4 E2B Instruct (4-bit) — fast, low memory' },
  ]
  const INFERENCE_CHOICES = [
    { value: 'bundled-mlx', label: 'Bundled MLX', desc: 'Runs a local MLX model inside the speech service (Apple Silicon). Downloads on first use.' },
    { value: 'ollama', label: 'Ollama', desc: 'Use a model served by Ollama (OpenAI-compatible API on :11434).' },
    { value: 'lmstudio', label: 'LM Studio', desc: 'Use a model loaded in LM Studio (:1234).' },
    { value: 'openai-compatible', label: 'OpenAI-compatible (llama.cpp / custom)', desc: 'Any local OpenAI-compatible server — llama.cpp server (:8080) or a custom URL.' },
    { value: 'anthropic', label: 'Claude (Anthropic API key)', desc: 'Your own Anthropic API key. Project content is sent to Anthropic and leaves this Mac.' },
    { value: 'openai', label: 'OpenAI (API key)', desc: 'Your own OpenAI API key. Project content is sent to OpenAI and leaves this Mac.' },
    { value: 'fireworks', label: 'Fireworks (API key)', desc: 'Fireworks open models via the OpenAI-compatible API. Project content is sent to Fireworks and leaves this Mac.' },
    { value: 'nexus', label: 'Fireworks Nexus (Anthropic format)', desc: 'Fireworks Nexus endpoint speaking the Anthropic Messages API, with your Fireworks key. Project content is sent to Fireworks and leaves this Mac.' },
  ]
  const CLOUD_MODELS = {
    anthropic: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
    openai: ['gpt-5.2', 'gpt-5-mini'],
    fireworks: [
      'accounts/fireworks/models/deepseek-v4p1-flash-1214',
      'accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast',
      'accounts/fireworks/models/glm-5p3-flash',
      'accounts/fireworks/models/kimi-k3p1-pro',
      'accounts/fireworks/models/glm-5p3',
      'accounts/fireworks/models/kimi-k3',
    ],
    nexus: [
      'auto',
      'accounts/fireworks/models/deepseek-v4p1-flash-1214',
      'accounts/fireworks/models/kimi-k3p1-pro',
      'accounts/fireworks/models/glm-5p3',
    ],
  }
  const CLOUD_CHOICES = new Set(['anthropic', 'openai', 'fireworks', 'nexus'])
  const isCloudChoice = (c) => CLOUD_CHOICES.has(c)
  const CLOUD_LABELS = { anthropic: 'Anthropic', openai: 'OpenAI', fireworks: 'Fireworks', nexus: 'Fireworks (Nexus)' }
  const PRESET_BASE = {
    ollama: 'http://localhost:11434/v1',
    lmstudio: 'http://localhost:1234/v1',
    'openai-compatible': 'http://localhost:8080/v1',
  }
  function choiceFromSettings(inf = {}) {
    if (isCloudChoice(inf.provider)) return inf.provider
    if (inf.provider !== 'openai-compatible') return 'bundled-mlx'
    if (inf.preset === 'ollama') return 'ollama'
    if (inf.preset === 'lmstudio') return 'lmstudio'
    return 'openai-compatible'
  }

  function renderInferenceSection(el, ctx) {
    const inf = ctx.settings?.inference || {}
    const initialChoice = choiceFromSettings(inf)
    el.innerHTML = `
      <h3>Inference</h3>
      <p class="hint">Optional model inference for free-form routing and natural spoken replies. Local providers run on your machine; cloud providers send project content to the provider. When off or unreachable, Calvin falls back to built-in replies.</p>
      <label class="radio-card"><input type="checkbox" id="infEnabled" ${inf.enabled ? 'checked' : ''} /><span><strong>Use a model</strong><small>Off: Calvin answers from built-in replies only.</small></span></label>
      <div class="radio-list" id="infProviders" role="radiogroup" aria-label="Inference provider">
        ${INFERENCE_CHOICES.map((c) => `<label class="radio-card"><input type="radio" name="infProvider" value="${c.value}" ${c.value === initialChoice ? 'checked' : ''} /><span><strong>${esc(c.label)}</strong><small>${esc(c.desc)}</small></span></label>`).join('')}
      </div>
      <label for="infBaseUrl">Base URL <small class="hint">(prefilled per provider; editable)</small>
        <input id="infBaseUrl" type="url" placeholder="${esc(PRESET_BASE[initialChoice] || '')}" value="${esc(inf.baseUrl || PRESET_BASE[initialChoice] || '')}" ${initialChoice === 'bundled-mlx' ? 'disabled' : ''} />
      </label>
      <label for="infApiKey" id="infKeyRow">Bearer token <small class="hint">(optional — custom endpoints only)</small>
        <input id="infApiKey" type="password" autocomplete="off" placeholder="${inf.apiKey ? '•••• saved — leave blank to keep' : 'optional'}" />
      </label>
      <p class="hint" id="infNotice" hidden></p>
      <div class="form-row">
        <label for="infTier">How much the model leads
          <select id="infTier">
            <option value="">Default for this provider/model</option>
            <option value="routed" ${inf.tier === 'routed' ? 'selected' : ''}>Routed — quick replies without the model</option>
            <option value="model-led" ${inf.tier === 'model-led' ? 'selected' : ''}>Model-led — the model calls curated tools</option>
          </select>
        </label>
        <label for="infModelSelect">Model
          <select id="infModelSelect"></select>
        </label>
        <label for="infModelInput">Model id <small class="hint">(overrides the list if filled)</small>
          <input id="infModelInput" type="text" autocomplete="off" placeholder="e.g. llama3.1 or mlx-community/Qwen2.5-7B-Instruct-4bit" value="${esc(inf.model || '')}" />
        </label>
      </div>
      <div class="account-actions">
        <button type="button" class="btn" id="infProbe">Test connection</button>
        <button type="button" class="btn" id="infSample">Sample test</button>
        <span class="test-result" id="infResult" aria-live="polite"></span>
      </div>
      <div class="section-actions">
        <button type="button" class="btn primary" id="infSave">Save inference settings</button>
      </div>`

    const q = (id) => el.querySelector(`#${id}`)
    const enabledEl = q('infEnabled')
    const baseUrlEl = q('infBaseUrl')
    const apiKeyEl = q('infApiKey')
    const keyRow = q('infKeyRow')
    const selectEl = q('infModelSelect')
    const inputEl = q('infModelInput')
    const resultEl = q('infResult')
    let fetchedModels = []

    const currentChoice = () => el.querySelector('input[name="infProvider"]:checked')?.value || 'bundled-mlx'
    const setResult = (text, cls = '') => {
      resultEl.className = `test-result ${cls}`
      resultEl.textContent = text
    }
    function fillModelSelect() {
      const choice = currentChoice()
      const current = inputEl.value.trim() || inf.model || ''
      const options = choice === 'bundled-mlx'
        ? BUNDLED_MODELS.map((m) => ({ id: m.id, label: m.label }))
        : isCloudChoice(choice)
          ? (CLOUD_MODELS[choice] || []).map((id) => ({ id, label: id }))
          : fetchedModels.map((id) => ({ id, label: id }))
      selectEl.innerHTML = `<option value="">${options.length ? '— pick a model —' : '— test connection to list models —'}</option>` + options.map((m) => `<option value="${esc(m.id)}" ${m.id === current ? 'selected' : ''}>${esc(m.label)}</option>`).join('')
    }
    function applyChoice() {
      const choice = currentChoice()
      const isBundled = choice === 'bundled-mlx'
      const cloud = isCloudChoice(choice)
      baseUrlEl.disabled = isBundled || cloud
      keyRow.hidden = isBundled
      keyRow.querySelector('small').textContent = cloud ? '(your own API key — stored in the OS keychain)' : '(optional — custom endpoints only)'
      const notice = q('infNotice')
      if (notice) {
        notice.hidden = !cloud
        notice.textContent = cloud
          ? `Cloud provider: project content (specs, plans, diffs, paths, tool results) is sent to ${CLOUD_LABELS[choice] || 'the provider'} and leaves this Mac. Cloud models always run model-led.`
          : ''
      }
      // Cloud providers are always model-led: no routed override is offered.
      const tierEl = q('infTier')
      if (tierEl) {
        tierEl.disabled = cloud
        if (cloud) tierEl.value = 'model-led'
        else if (tierEl.value === 'model-led' && !inf.tier) tierEl.value = ''
      }
      if (isBundled) {
        baseUrlEl.value = ''
        inputEl.value = BUNDLED_MODELS.some((m) => m.id === (inputEl.value || inf.model)) ? inputEl.value || inf.model : BUNDLED_MODELS[0].id
      } else if (cloud) {
        // Cloud providers never take a base URL; keep the model when it belongs
        // to the chosen provider, otherwise default to that provider's first model.
        baseUrlEl.value = ''
        const models = CLOUD_MODELS[choice] || []
        const cur = inputEl.value.trim() || inf.model || ''
        if (!models.includes(cur)) inputEl.value = models[0] || ''
      } else if (!baseUrlEl.value || Object.values(PRESET_BASE).includes(baseUrlEl.value)) {
        baseUrlEl.value = PRESET_BASE[choice] || ''
      }
      fetchedModels = []
      fillModelSelect()
    }
    function draft() {
      const choice = currentChoice()
      const baseUrl = baseUrlEl.value.trim()
      let provider = 'bundled-mlx'
      let preset = null
      if (isCloudChoice(choice)) {
        provider = choice
      } else if (choice !== 'bundled-mlx') {
        provider = 'openai-compatible'
        if (choice === 'ollama' || choice === 'lmstudio') preset = choice
        else preset = !baseUrl || baseUrl === PRESET_BASE['openai-compatible'] ? 'llamacpp' : 'custom'
      }
      return {
        enabled: enabledEl.checked,
        provider,
        preset,
        baseUrl: provider === 'openai-compatible' ? baseUrl || null : null,
        apiKey: provider === 'bundled-mlx' ? undefined : apiKeyEl.value.trim() || undefined,
        model: inputEl.value.trim() || selectEl.value || inf.model || '',
        tier: q('infTier')?.value || null,
      }
    }

    el.querySelectorAll('input[name="infProvider"]').forEach((r) => r.addEventListener('change', applyChoice))
    selectEl.addEventListener('change', () => {
      if (selectEl.value) inputEl.value = selectEl.value
    })
    q('infProbe').addEventListener('click', async () => {
      const d = draft()
      setResult('Testing…')
      try {
        const probe = await api('/api/settings/inference/probe', { provider: d.provider, preset: d.preset, baseUrl: d.baseUrl, apiKey: d.apiKey, model: d.model })
        if (probe.ok) {
          setResult(`✓ ${probe.detail}`, 'ok')
          if (d.provider !== 'bundled-mlx') {
            const models = await api('/api/settings/inference/models', { provider: d.provider, preset: d.preset, baseUrl: d.baseUrl, apiKey: d.apiKey, model: d.model })
            if (models.ok) {
              fetchedModels = models.models || []
              fillModelSelect()
              if (!inputEl.value && fetchedModels.length) inputEl.value = fetchedModels[0]
            }
          }
        } else setResult(`✗ ${probe.detail || 'Connection failed'}`, 'error')
      } catch (err) {
        setResult(`✗ ${err.message}`, 'error')
      }
    })
    q('infSample').addEventListener('click', async () => {
      const d = draft()
      setResult('Running sample…')
      try {
        const res = await api('/api/settings/inference/test', { provider: d.provider, preset: d.preset, baseUrl: d.baseUrl, apiKey: d.apiKey, model: d.model })
        if (res.ok) {
          const r = res.route
          setResult(`✓ ${r.ok ? `routed "${r.intent}" (confidence ${Number(r.confidence).toFixed(2)})` : `route rejected: ${r.reason || 'unknown'}`} · reply: "${res.speech}"${res.humanized ? ' (humanized)' : ''}`, 'ok')
        } else setResult(`✗ ${res.error || 'Sample test failed'}`, 'error')
      } catch (err) {
        setResult(`✗ ${err.message}`, 'error')
      }
    })
    q('infSave').addEventListener('click', async () => {
      const d = draft()
      try {
        const res = await api('/api/settings/inference', d, 'PUT')
        if (!res.ok) return setResult(`✗ ${res.error?.message || 'Could not save'}`, 'error')
        setResult('✓ Saved', 'ok')
        await ctx.refresh?.()
        await ctx.onSettingsChanged?.()
        toast(d.enabled ? `Inference saved: ${res.inference?.label || d.provider} · ${d.model}` : 'Inference saved (off)')
      } catch (err) {
        setResult(`✗ ${err.message}`, 'error')
      }
    })

    applyChoice()
    fillModelSelect()
  }

  sections.push({ id: 'inference', title: 'Inference', render: renderInferenceSection })


  // ---------- Voice & language section ----------
  function renderVoiceSection(el, ctx) {
    const cur = ctx.settings?.voice || { voice: 'af_heart', speed: 1.0, language: 'en' }
    el.innerHTML = `
      <h3>Voice &amp; language</h3>
      <p class="hint">Choose how Calvin sounds. Speech recognition is English-only for now; more languages are planned.</p>
      <div id="voiceBody"><p class="hint">Loading voices…</p></div>`
    const body = el.querySelector('#voiceBody')

    api('/api/settings/voice/options')
      .then((opts) => {
        const voices = opts.voices || []
        const accents = [...new Set(voices.map((v) => v.accent))]
        const speed = opts.speed || { min: 0.8, max: 1.25, default: 1.0 }
        const languages = opts.languages || [{ code: 'en', label: 'English', note: 'More languages are planned.' }]
        const current = opts.current || cur
        body.innerHTML = `
          <div class="form-grid">
            <label for="voiceSelect">Voice
              <select id="voiceSelect">
                ${accents.map((accent) => `<optgroup label="${esc(accent)}">${voices.filter((v) => v.accent === accent).map((v) => `<option value="${esc(v.id)}" ${v.id === current.voice ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}</optgroup>`).join('')}
              </select>
            </label>
            <label for="voiceSpeed">Speed <span class="range-row"><input id="voiceSpeed" type="range" min="${speed.min}" max="${speed.max}" step="0.05" value="${esc(current.speed)}" /><output id="voiceSpeedOut">${Number(current.speed).toFixed(2)}×</output></span></label>
            <label for="voiceLang">Language
              <select id="voiceLang" ${languages.length <= 1 ? 'disabled' : ''}>
                ${languages.map((l) => `<option value="${esc(l.code)}" ${l.code === current.language ? 'selected' : ''}>${esc(l.label)}</option>`).join('')}
              </select>
              <small class="hint">${esc(languages[0]?.note || 'English only for now — more languages are planned.')}</small>
            </label>
          </div>
          <div class="account-actions">
            <button type="button" class="btn" id="voicePreview">Preview voice</button>
            <span class="test-result" id="voiceResult" aria-live="polite"></span>
          </div>
          <div class="section-actions">
            <button type="button" class="btn primary" id="voiceSave">Save voice settings</button>
          </div>`
        const q = (id) => body.querySelector(`#${id}`)
        const voiceEl = q('voiceSelect')
        const speedEl = q('voiceSpeed')
        const speedOut = q('voiceSpeedOut')
        const langEl = q('voiceLang')
        const resultEl = q('voiceResult')
        const setResult = (text, cls = '') => {
          resultEl.className = `test-result ${cls}`
          resultEl.textContent = text
        }
        speedEl.addEventListener('input', () => {
          speedOut.textContent = `${Number(speedEl.value).toFixed(2)}×`
        })
        q('voicePreview').addEventListener('click', async () => {
          setResult('Synthesizing…')
          try {
            const res = await fetch('/api/settings/voice/preview', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ voice: voiceEl.value, speed: Number(speedEl.value) }),
            })
            if (!res.ok) {
              const err = await res.json().catch(() => ({}))
              setResult(`✗ ${err.error || `Preview failed (HTTP ${res.status})`}`, 'error')
              return
            }
            const blob = await res.blob()
            const url = URL.createObjectURL(blob)
            const audio = new Audio(url)
            audio.onended = () => URL.revokeObjectURL(url)
            await audio.play()
            setResult(`✓ Playing ${voiceEl.options[voiceEl.selectedIndex]?.text || voiceEl.value}`, 'ok')
          } catch (err) {
            setResult(`✗ ${err.message || 'Could not play preview'}`, 'error')
          }
        })
        q('voiceSave').addEventListener('click', async () => {
          try {
            const res = await api('/api/settings/voice', { voice: voiceEl.value, speed: Number(speedEl.value), language: langEl.value }, 'PUT')
            if (!res.ok) return setResult(`✗ ${res.error?.message || 'Could not save'}`, 'error')
            setResult(res.speechServiceUpdated ? '✓ Saved — applied to the speech service' : '✓ Saved — start the speech service to hear it', 'ok')
            await ctx.refresh?.()
            await ctx.onSettingsChanged?.()
            toast(`Voice saved: ${res.voice?.label || res.voice?.voice}`)
          } catch (err) {
            setResult(`✗ ${err.message}`, 'error')
          }
        })
      })
      .catch((err) => {
        body.innerHTML = `<p class="test-result error">Could not load voice options: ${esc(err.message)}</p>`
      })
  }

  sections.push({ id: 'voice', title: 'Voice & language', render: renderVoiceSection })

  // ---------- Memory section (facts Calvin remembers: view, edit, remove) ----------
  function renderMemorySection(el, ctx) {
    el.innerHTML = `
      <h3>Memory</h3>
      <p class="hint">Facts Calvin remembers about you and your project — your stack, conventions, skill level, goals, and why decisions were made. It only saves one after you say yes, and forgetting closes the old fact — nothing is deleted.</p>
      <div class="memory-list" id="memoryList"><p class="hint">Loading memory…</p></div>
      <div class="form-row memory-add">
        <label for="memoryText">Add a fact
          <input id="memoryText" type="text" autocomplete="off" placeholder="e.g. I'm new to TypeScript, or we use pnpm workspaces" />
        </label>
        <label for="memoryScope">Scope
          <select id="memoryScope"><option value="user">User</option><option value="project">This project</option></select>
        </label>
      </div>
      <div class="section-actions">
        <button type="button" class="btn primary" id="memoryAdd">Remember it</button>
        <span class="test-result" id="memoryResult" aria-live="polite"></span>
      </div>`
    const list = el.querySelector('#memoryList')
    const result = el.querySelector('#memoryResult')
    const render = (data) => {
      const facts = data?.facts || []
      const caps = data?.caps || { user: 30, project: 50 }
      list.innerHTML = facts.length
        ? `<p class="hint">${facts.length} fact${facts.length === 1 ? '' : 's'} in force (limit ${caps.user} user, ${caps.project} per project).</p>` +
          facts
            .map(
              (f) =>
                `<div class="memory-row" data-id="${esc(f.id)}"><span class="memory-scope">${esc(f.scope === 'project' ? 'project' : 'user')}</span><span class="memory-text">${esc(f.text)}</span><span class="memory-actions"><button type="button" class="btn" data-edit="${esc(f.id)}">Edit</button><button type="button" class="btn" data-remove="${esc(f.id)}">Remove</button></span></div>`,
            )
            .join('')
        : '<p class="hint">Nothing remembered yet. Say "remember that we use pnpm workspaces" in chat, or add a fact here.</p>'
    }
    const load = async () => {
      try {
        render(await api('/api/memory'))
      } catch (err) {
        list.innerHTML = `<p class="test-result error">${esc(err.message)}</p>`
      }
    }
    list.addEventListener('click', async (ev) => {
      const editBtn = ev.target.closest('[data-edit]')
      const removeBtn = ev.target.closest('[data-remove]')
      if (editBtn) {
        const row = editBtn.closest('.memory-row')
        const textEl = row.querySelector('.memory-text')
        const input = document.createElement('input')
        input.type = 'text'
        input.value = textEl.textContent
        input.className = 'memory-edit'
        textEl.replaceWith(input)
        input.focus()
        editBtn.textContent = 'Save'
        const id = editBtn.dataset.edit
        delete editBtn.dataset.edit
        editBtn.addEventListener(
          'click',
          async () => {
            try {
              render(await api(`/api/memory/${encodeURIComponent(id)}`, { text: input.value }, 'PATCH'))
              toast('Memory updated')
            } catch (err) {
              result.className = 'test-result error'
              result.textContent = `✗ ${err.message}`
            }
          },
          { once: true },
        )
        return
      }
      if (removeBtn) {
        try {
          render(await api(`/api/memory/${encodeURIComponent(removeBtn.dataset.remove)}`, undefined, 'DELETE'))
          toast('Forgotten')
        } catch (err) {
          result.className = 'test-result error'
          result.textContent = `✗ ${err.message}`
        }
      }
    })
    el.querySelector('#memoryAdd').addEventListener('click', async () => {
      const textEl = el.querySelector('#memoryText')
      const scopeEl = el.querySelector('#memoryScope')
      const text = textEl.value.trim()
      if (!text) return
      try {
        const res = await api('/api/memory', { text, scope: scopeEl.value })
        textEl.value = ''
        render(res)
        result.className = 'test-result ok'
        result.textContent = res.superseded ? '✓ Saved — replaced the old fact' : '✓ Saved'
      } catch (err) {
        result.className = 'test-result error'
        result.textContent = `✗ ${err.message}`
      }
    })
    load()
  }
  sections.push({ id: 'memory', title: 'Memory', render: renderMemorySection })

  // ---------- History: reachable from Settings (and ⌘K) ----------
  function renderHistorySection(el, ctx) {
    el.innerHTML = `
      <h3>History</h3>
      <p class="hint">Search past sessions, plans, hand-offs, explanations and decisions. Also available from ⌘K.</p>
      <div class="section-actions"><button type="button" class="btn" id="openHistoryPanel">Open history</button></div>`
    el.querySelector('#openHistoryPanel').addEventListener('click', () => {
      closeSettings()
      ctx.openPanel?.('history')
    })
  }
  sections.push({ id: 'history', title: 'History', render: renderHistorySection })

  // ---------- Offers (experimental): proactive offers, off by default ----------
  function renderForemanSection(el, ctx) {
    const f = ctx.settings?.foreman || { enabled: false, morningTriageAt: '08:30' }
    el.innerHTML = `
      <h3>Offers (experimental)</h3>
      <p class="hint">Off by default. When on, Calvin watches your Claude Code sessions, blocking reviews and scheduled rituals, and offers to act (the bell in the top bar, the Offers panel and the switch in the left rail appear). It never acts on its own — every offer waits for your yes.</p>
      <label class="radio-card"><input type="checkbox" id="foremanEnabled" ${f.enabled ? 'checked' : ''} /><span><strong>Offers (experimental)</strong><small>Offer to act when something finishes, becomes blocking, or is due.</small></span></label>
      <label for="foremanTriageAt">Morning check-in time <small class="hint">(local time, 24-hour)</small>
        <input id="foremanTriageAt" type="time" value="${esc(f.morningTriageAt || '08:30')}" />
      </label>
      <div class="section-actions">
        <button type="button" class="btn primary" id="foremanSave">Save offers settings</button>
        <span class="test-result" id="foremanResult" aria-live="polite"></span>
      </div>`
    const enabledEl = el.querySelector('#foremanEnabled')
    const timeEl = el.querySelector('#foremanTriageAt')
    const resultEl = el.querySelector('#foremanResult')
    const setResult = (text, cls = '') => {
      resultEl.className = `test-result ${cls}`
      resultEl.textContent = text
    }
    el.querySelector('#foremanSave').addEventListener('click', async () => {
      try {
        const res = await api('/api/settings/foreman', { enabled: enabledEl.checked, morningTriageAt: timeEl.value }, 'PUT')
        if (!res.ok) return setResult(`✗ ${res.error?.message || 'Could not save'}`, 'error')
        setResult(res.foreman?.enabled ? '✓ Saved — offers are on' : '✓ Saved — offers are off', 'ok')
        await ctx.refresh?.()
        await ctx.onSettingsChanged?.()
        toast(res.foreman?.enabled ? 'Offers on' : 'Offers off — no proactive offers')
      } catch (err) {
        setResult(`✗ ${err.message}`, 'error')
      }
    })
  }

  sections.push({ id: 'foreman', title: 'Offers (experimental)', render: renderForemanSection })

  return {
    registerSection(section) {
      sections.push(section)
    },
    openSettings,
    closeSettings,
    openWizard,
    closeWizard,
    // First run uses the in-conversation setup card (no modal over it); the
    // wizard stays available from Settings.
    async maybeAutoWizard() {
      return false
    },
    getSettings: () => settings,
  }
}
