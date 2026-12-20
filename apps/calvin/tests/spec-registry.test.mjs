import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAppServer } from '../../../libs/infrastructure/server/http-server.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'
import { SettingsStore } from '../../../libs/infrastructure/config/settings-store.mjs'
import { DEFAULT_REGISTRY, SPEC_REGISTRIES, normalizeRegistry, registryOptions } from '../../../libs/infrastructure/config/spec-registry.mjs'
import { DEFAULT_REGISTRIES, REGISTRY_COPY, registryBaseUrl, registryCardsHtml } from '../../../libs/ui/public/settings.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const RITUALS_DIR = path.join(ROOT, 'rituals')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const noHarness = { detect: () => ({ available: false }), listSessions: () => [], getSession: () => null }

async function startApp(t, { env = {} } = {}) {
  const app = createAppServer({
    appId: 'calvin',
    appName: 'Calvin',
    publicDirs: [],
    ritualsDir: RITUALS_DIR,
    demoKeysFile: null,
    settingsFile: null,
    env: { CODEPLANS_MCP_URL: 'http://127.0.0.1:1/api/mcp/voice/mcp', VOICE_HTTP_URL: 'http://127.0.0.1:1', ...env },
    Orchestrator,
    harnessAdapter: noHarness,
  })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => app.server.close())
  return `http://127.0.0.1:${app.server.address().port}`
}

test('spec registry list: CodePlans is the one available registry; GitHub folder, local folder and Notion are coming soon', () => {
  assert.deepEqual(
    SPEC_REGISTRIES.map((r) => [r.id, r.name, r.status]),
    [
      ['codeplans', 'CodePlans', 'available'],
      ['github-folder', 'GitHub folder', 'soon'],
      ['local-folder', 'Local folder', 'soon'],
      ['notion', 'Notion', 'soon'],
    ],
  )
  assert.equal(SPEC_REGISTRIES[0].description, 'Specs, plans, reviews and decisions, with history.')
  assert.equal(SPEC_REGISTRIES[1].description, 'Specs as Markdown in a repo folder.')
  assert.equal(SPEC_REGISTRIES[2].description, 'Specs as Markdown on this machine.')
  assert.equal(SPEC_REGISTRIES[3].description, 'Specs as Notion pages.')
  // Only an available registry normalises; anything else falls back to CodePlans.
  assert.equal(DEFAULT_REGISTRY, 'codeplans')
  assert.equal(normalizeRegistry('codeplans'), 'codeplans')
  assert.equal(normalizeRegistry('notion'), 'codeplans')
  assert.equal(normalizeRegistry('github-folder'), 'codeplans')
  assert.equal(normalizeRegistry(''), 'codeplans')
  assert.equal(registryOptions().length, 4)
  // The UI fallback list matches the server list.
  assert.deepEqual(DEFAULT_REGISTRIES.map((r) => r.id), SPEC_REGISTRIES.map((r) => r.id))
})

test('settings: the registry setting defaults to codeplans (with or without CODEPLANS_* env) and is exposed read-only', () => {
  const plain = new SettingsStore({ env: {} })
  assert.equal(plain.registry, 'codeplans')
  assert.equal(plain.redacted().registry, 'codeplans')
  assert.equal(plain.redacted().registries.length, 4)
  const withEnv = new SettingsStore({ env: { CODEPLANS_API_KEY: 'cpk_x', CODEPLANS_MCP_URL: 'http://localhost:4123/api/mcp/voice/mcp' } })
  assert.equal(withEnv.registry, 'codeplans')
  // A stored unknown registry never selects a coming-soon one.
  const file = path.join(fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'calvin-reg-')), 'settings.json')
  fs.writeFileSync(file, JSON.stringify({ registry: 'notion' }))
  assert.equal(new SettingsStore({ filePath: file, env: {} }).registry, 'codeplans')
})

test('/api/config and /api/settings expose the registry list and the registry setting', async (t) => {
  const base = await startApp(t, { env: { CODEPLANS_API_KEY: 'cpk_test' } })
  const cfg = await (await fetch(`${base}/api/config`)).json()
  assert.equal(cfg.registry, 'codeplans')
  assert.deepEqual(cfg.registries.map((r) => [r.id, r.status]), [['codeplans', 'available'], ['github-folder', 'soon'], ['local-folder', 'soon'], ['notion', 'soon']])
  const settings = await (await fetch(`${base}/api/settings`)).json()
  assert.equal(settings.registry, 'codeplans')
  assert.equal(settings.registries.length, 4)
})

test('registry cards: 4 cards, only CodePlans is enabled and selectable; coming-soon cards are disabled with no action, no inputs and no waitlist', () => {
  const html = registryCardsHtml(DEFAULT_REGISTRIES, { selected: 'codeplans', action: 'registry' })
  assert.equal((html.match(/class="registry-card(?=[ "])/g) || []).length, 4, 'four registry cards')
  assert.equal((html.match(/class="registry-card soon"/g) || []).length, 3, 'three coming-soon cards')
  assert.equal((html.match(/disabled aria-disabled="true" tabindex="-1"/g) || []).length, 3, 'coming-soon cards are disabled and not focusable')
  assert.equal((html.match(/data-act="registry"/g) || []).length, 1, 'only CodePlans is a selectable card')
  assert.match(html, /data-act="registry" data-v="codeplans"/)
  assert.match(html, /aria-label="Spec registry"/)
  // The coming-soon cards carry no action, no form controls and no waitlist.
  for (const id of ['github-folder', 'local-folder', 'notion']) assert.equal(html.includes(id), false, `no action wiring for ${id}`)
  assert.equal(/<input|<form|waitlist|notify me|join/i.test(html), false, 'no form, input or waitlist behind coming-soon cards')
  assert.equal((html.match(/Coming soon/g) || []).length, 3)
  // The available registry reads "Available" before connecting and "Connected" after.
  assert.match(html, /<b>CodePlans<\/b><span class="badge">Available<\/span>/)
  assert.equal(html.includes('>Active<'), false, 'no ACTIVE badge before connecting')
  const connectedHtml = registryCardsHtml(DEFAULT_REGISTRIES, { selected: 'codeplans', action: 'registry', connected: true })
  assert.match(connectedHtml, /<b>CodePlans<\/b><span class="badge on">Connected<\/span>/)
  assert.equal((connectedHtml.match(/Coming soon/g) || []).length, 3)
  assert.match(html, /Specs, plans, reviews and decisions, with history\./)
  assert.match(html, /Specs as Markdown in a repo folder\./)
  assert.match(html, /Specs as Markdown on this machine\./)
  assert.match(html, /Specs as Notion pages\./)
  // A coming-soon id can never be selected.
  assert.equal(registryCardsHtml(DEFAULT_REGISTRIES, { selected: 'notion' }).includes('registry-card active'), false)
})

test('first-run setup: step 2 "Choose where your specs live" renders the registry cards from config and keeps the CodePlans form', () => {
  const js = read('libs/ui/public/factory.js')
  const settings = read('libs/ui/public/settings.js')
  assert.match(js, /<b>Choose where your specs live<\/b><p>\$\{esc\(REGISTRY_COPY\)\}<\/p>/)
  assert.match(js, /registryCardsHtml\(cfg\.registries \|\| DEFAULT_REGISTRIES, \{ selected: S\.registryPick \|\| cfg\.registry \|\| 'codeplans', action: 'registry', connected: linked \}\)/)
  assert.equal(REGISTRY_COPY, 'Calvin keeps every spec, plan and decision in a spec registry. Pick one.')
  assert.equal(js.includes('Connect CodePlans'), false, 'step 2 no longer says "Connect CodePlans"')
  // Today's CodePlans form is unchanged (URL, read key, write key optional, Connect).
  assert.match(js, /id="setupUrl"/)
  assert.match(js, /id="setupKey"/)
  assert.match(js, /id="setupWriteKey"/)
  assert.match(js, /data-act="setupConnect">Connect<\/button>/)
  // Once connected: "Connected to CodePlans." plus a small Change link.
  assert.match(js, /<p class="registry-connected">Connected to CodePlans\. <button class="btn ghost" data-act="setupChange">Change<\/button><\/p>/)
  assert.match(js, /registry: \(v\) => \{\n    if \(v !== 'codeplans'\) return/)
  // The setup greeting talks about "your spec registry".
  assert.match(js, /keep every decision on record in your spec registry/)
  // Settings: the CodePlans section is now "Spec registry" with the same cards and the details under CodePlans.
  assert.match(settings, /<h3>Spec registry<\/h3>/)
  assert.equal(settings.includes('<h3>CodePlans account</h3>'), false)
  assert.match(settings, /\$\{registryCardsHtml\(registries, \{ selected: registryId, connected \}\)\}/)
  assert.match(settings, /<div class="registry-details" data-registry="codeplans">\s*\n\s*<h4>CodePlans<\/h4>/)
  assert.match(settings, /Connected to CodePlans/)
  assert.match(settings, /id="accLocalCodePlans">Set up a local CodePlans for me<\/button>/, 'the local CodePlans helper stays under CodePlans')
  assert.match(settings, /id="accChange">Change<\/button>/)
})

test('labels: the top pill says "Registry · CodePlans"; the card link stays; generic copy and the model context say "spec registry"', () => {
  const js = read('libs/ui/public/factory.js')
  assert.match(js, /'Registry · CodePlans down' : c\.codeplans === 'missing' \? 'Registry · CodePlans not connected' : 'Registry · CodePlans'/)
  assert.match(js, /<span class="dot \$\{c\.codeplans === 'down' \? 'down' : c\.codeplans === 'missing' \? 'missing' : ''\}"><\/span>/, 'the status dot stays')
  assert.match(js, /<span class="target">\$\{ICON\.arrow\}CodePlans<\/span>/, 'the → CodePlans link on cards stays')
  // Model-led context names the registry as "the spec registry (CodePlans)".
  const modelLed = read('libs/domain/src/model-led.mjs')
  assert.match(modelLed, /live in the spec registry \(CodePlans is the registry connected today\)/)
  const orchestrator = read('libs/domain/src/orchestrator.mjs')
  assert.match(orchestrator, /WRITES — the user\\?'s spec registry \(CodePlans\) key can write\./)
  assert.match(orchestrator, /keep your spec registry current/)
  // Generic welcome / greeting says "your spec registry".
  const greeting = read('libs/infrastructure/server/greeting.mjs')
  assert.match(greeting, /Your spec registry \(CodePlans\) isn't answering right now/)
  // README: one paragraph, no over-claiming.
  const readme = read('README.md')
  assert.match(readme, /Calvin keeps specs, plans and decisions in a spec registry\. CodePlans is the registry supported today; GitHub folder, local folder and Notion are planned\./)
})

test('follow-ups: left-rail copy, base-URL-only connected line, Available/Connected badge, "Use a model" without "deterministic router"', () => {
  const js = read('libs/ui/public/factory.js')
  const settings = read('libs/ui/public/settings.js')
  // 1. Left rail empty state says "your spec registry".
  assert.match(js, /Once your spec registry is connected, anything that needs your decision shows up here\./)
  assert.equal(js.includes('Once CodePlans is connected'), false)
  // 2. Settings shows the base URL only: "Connected to CodePlans at localhost:4123 as Alex Chen."
  assert.equal(registryBaseUrl({ mcpUrl: 'http://localhost:4123/api/mcp/voice/mcp', name: 'Alex Chen' }), 'localhost:4123')
  assert.equal(registryBaseUrl({ url: 'https://codeplans.example.com/api/mcp/voice/mcp' }), 'codeplans.example.com')
  assert.equal(registryBaseUrl({ url: 'http://localhost:4123' }), 'localhost:4123')
  assert.equal(registryBaseUrl({}), '')
  assert.match(settings, /Connected to CodePlans\$\{baseUrl \? ` at \$\{esc\(baseUrl\)\}` : ''\}\$\{settings\?\.account\?\.name \? ` as \$\{esc\(settings\.account\.name\)\}` : ''\}\./)
  assert.equal(settings.includes('Connected to CodePlans${where'), false, 'no raw endpoint in the connected line')
  // 3. Badge is Available before connecting and Connected after (not ACTIVE).
  const before = registryCardsHtml(DEFAULT_REGISTRIES, { selected: 'codeplans' })
  assert.match(before, /<span class="badge">Available<\/span>/)
  assert.equal(before.includes('Active'), false)
  assert.match(registryCardsHtml(DEFAULT_REGISTRIES, { selected: 'codeplans', connected: true }), /<span class="badge on">Connected<\/span>/)
  // 4. Settings → Inference: "Use a model" with the plain hint; no "deterministic router" anywhere in the UI.
  assert.match(settings, /<strong>Use a model<\/strong><small>Off: Calvin answers from built-in replies only\.<\/small>/)
  assert.equal(settings.includes('Use local inference'), false)
  for (const file of ['libs/ui/public/factory.js', 'libs/ui/public/settings.js']) {
    assert.equal(/deterministic router/i.test(read(file)), false, `${file} must not say "deterministic router"`)
  }
})
