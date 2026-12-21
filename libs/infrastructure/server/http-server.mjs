/**
 * Shared HTTP server for the Calvin apps.
 *
 * Serves the static UI (app public dir + shared libs/ui/public) and a small
 * JSON API used by the browser UI and the Python speech service:
 *   GET  /api/config                — app config, users (no secrets), inference status
 *   POST /api/session               — start a session { userId } or { apiKey }
 *   POST /api/turn                  — { sessionId, modality: voice|text|card, text, actionId? } → TurnResult
 *   POST /api/utterance             — alias for /api/turn with modality "voice" (speech service / older clients)
 *   POST /api/reset                 — { sessionId }
 *
 * Apps supply their own static dirs and mode:
 *   - apps/calvin-harness: demo keys file + demo-user picker (test harness)
 *   - apps/calvin:     real account configuration (no demo keys)
 *
 * Config (env):
 *   PORT                  default 4177
 *   CODEPLANS_MCP_URL     default http://localhost:4123/api/mcp/voice/mcp (voice toolset)
 *   CODEPLANS_KEYS_FILE   demo keys file (calvin-harness only)
 *   CODEPLANS_API_KEY     single API key session (calvin / desktop)
 *   VOICE_WS_URL          default ws://localhost:4180
 *   INFERENCE_ENABLED / INFERENCE_URL / INFERENCE_MODEL / INFERENCE_TIMEOUT_MS
 *   CALVIN_DB_PATH        SQLite file for Calvin's own database (unset = no database)
 */

import http from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { CodePlansClient } from '../mcp-client.mjs'
import { createInferenceProvider, describeInference } from '../inference/factory.mjs'
import { defaultTierFor } from '../inference/cloud.mjs'
import { acceptHumanizedSpeech, validateInferredRoute } from '../inference/policy.mjs'
import { SettingsStore } from '../config/settings-store.mjs'
import { KOKORO_VOICES, SPEED_DEFAULT, SPEED_MAX, SPEED_MIN, SUPPORTED_LANGUAGES, VALID_VOICE_IDS, voiceLabel } from '../config/voice-options.mjs'
import { normalizeAccountUrl, testAccountConnection } from './account.mjs'
import { buildGreeting, buildSessionGreeting } from './greeting.mjs'
import { loadRitualsFromDir } from '../rituals.mjs'
import { createLearnedRitualStore, learnedRitualsDir } from '../learned-rituals.mjs'
import { openDatabase, importLegacyConfig, recordDecision, startRitualRun, updateRitualRun, getRitualRun, upsertProject, listProjects, setActiveProject, getActiveProject, listForemanEvents, getSetting, setSetting, createMemoryStore, createSessionSearch, decisionSearchText, MEMORY_CAPS, MEMORY_SCOPES, createForemanStore, createMemoryForemanStore } from '../db/index.mjs'
import { ConnectorRegistry, createCodePlansRegistryConnector, createClaudeCodeHarnessConnector, createGitHubCodeHostConnector, createClaudeRunner, createTranscriptAdapter } from '../connectors/index.mjs'
import { annotateQueueRows, buildDesk, buildHistory, createRunningLabels, defaultSectionLabel } from './desk.mjs'
import { effortMinutes, plainSectionLabel } from '../plain.mjs'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

export function loadKeyEntries(keysFile) {
  if (!keysFile || !existsSync(keysFile)) return []
  try {
    const raw = JSON.parse(readFileSync(keysFile, 'utf8'))
    return Object.entries(raw).map(([label, v]) => {
      const name = v.name || label
      const [fullName, rolePart] = label.split(' (')
      const role = rolePart ? rolePart.replace(/\)$/, '') : ''
      const email = `${fullName.toLowerCase().replace(/\s+/g, '.')}@codeplans.local`
      return { id: fullName.toLowerCase().replace(/\s+/g, '-'), label, name: fullName, role, email, userId: v.userId, key: v.key }
    })
  } catch (err) {
    console.error?.('Could not read keys file:', err?.message)
    return []
  }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(text)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Error('Body too large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('Invalid JSON body')
  }
}

function walkthroughState(walk) {
  if (!walk) return null
  const agenda = walk.agenda || []
  const outcomes = walk.outcomes || []
  const done = new Set(outcomes.map((o) => o.index))
  const from = walk.phase === 'closed' ? agenda.length : Math.max(0, Number(walk.cursor) || 0)
  let remainingMin = 0
  for (let i = from; i < agenda.length; i++) if (!done.has(i)) remainingMin += effortMinutes(agenda[i].effort)
  return {
    phase: walk.phase,
    cursor: walk.cursor,
    total: agenda.length,
    outcomes: outcomes.length,
    checkedAt: walk.checkedAt || null,
    remainingMin,
    agenda: agenda.map((a, i) => ({
      key: a.key,
      title: a.title,
      section: a.section,
      sectionLabel: defaultSectionLabel(a.section) === a.section ? plainSectionLabel(a.section) : defaultSectionLabel(a.section),
      subjectType: a.subjectType,
      subjectId: a.subjectId,
      version: a.version ?? null,
      canDecide: Boolean(a.canDecide || a.canRatify),
      running: Boolean(a.running),
      line: a.line || null,
      effort: a.effort ?? null,
      index: i,
    })),
    results: outcomes.map((o) => ({ index: o.index, key: o.key, title: o.title, outcome: o.outcome, detail: o.detail || null })),
  }
}

export function orchestratorState(orchestrator) {
  const ctx = orchestrator.ctx
  return {
    user: ctx.user,
    lens: ctx.lens || ctx.defaultLens,
    lenses: ctx.lenses,
    defaultLens: ctx.defaultLens,
    product: ctx.activeProduct,
    asset: ctx.activeAsset,
    focus: ctx.focusReview ? { title: ctx.focusReview.title, subjectType: ctx.focusReview.subjectType, version: ctx.focusReview.version, running: Boolean(ctx.focusReview.running) } : null,
    pendingConfirmation: ctx.pendingConfirmation
      ? { title: ctx.pendingConfirmation.title, decision: ctx.pendingConfirmation.decision, version: ctx.pendingConfirmation.version, expiresAt: ctx.pendingConfirmation.expiresAt }
      : null,
    pendingOffer: ctx.pendingOffer
      ? { intent: ctx.pendingOffer.intent, args: ctx.pendingOffer.args || {}, question: ctx.pendingOffer.question, expiresAt: ctx.pendingOffer.expiresAt }
      : null,
    foremanOffer: ctx.foremanOffer
      ? { id: ctx.foremanOffer.id, kind: ctx.foremanOffer.kind, ref: ctx.foremanOffer.ref, question: ctx.foremanOffer.question }
      : null,
    ritual: ctx.ritual
      ? {
          id: ctx.ritual.id,
          title: ctx.ritual.title,
          role: ctx.ritual.role,
          stepIndex: ctx.ritual.stepIndex,
          total: ctx.ritual.steps.length,
          completed: Boolean(ctx.ritual.completed),
          steps: ctx.ritual.steps.map((st, i) => ({ id: st.id, title: st.title, status: ctx.ritual.completed || i < ctx.ritual.stepIndex ? 'done' : i === ctx.ritual.stepIndex ? 'now' : 'todo' })),
        }
      : null,
    walkthrough: walkthroughState(ctx.ritual?.walk),
  }
}

/**
 * Create the HTTP server (not yet listening). Returns { server, sessions, config }.
 */
/**
 * Local repository folders stored against registry product ids. Existing local
 * projects (the old "Name your project" step) are migrated once: a project
 * whose name matches a registry product attaches its folder to that product;
 * anything else is kept as an unattached folder setting (never a nav level).
 */
function readProductFolders(db, products = []) {
  if (!db) return { byProduct: {}, unattached: [] }
  const byProduct = { ...(getSetting(db, 'productFolders') || {}) }
  let unattached = Array.isArray(getSetting(db, 'unattachedFolders')) ? getSetting(db, 'unattachedFolders') : []
  const migrated = getSetting(db, 'productFoldersMigrated') === true
  if (!migrated) {
    const projects = listProjects(db)
    for (const pr of projects) {
      const repoPath = String(pr.repoPath || '').trim()
      if (!repoPath) continue
      const name = String(pr.name || '').trim().toLowerCase()
      const match = products.find((p) => String(p.name || '').toLowerCase() === name || (p.slug && String(p.slug).toLowerCase() === name) || (pr.registryProductId && p.id === pr.registryProductId))
      if (match && match.id) {
        if (!byProduct[match.id]) byProduct[match.id] = repoPath
      } else if (!unattached.some((u) => u.repoPath === repoPath)) {
        unattached.push({ name: pr.name || 'Project', repoPath })
      }
    }
    setSetting(db, 'productFolders', byProduct)
    setSetting(db, 'unattachedFolders', unattached)
    setSetting(db, 'productFoldersMigrated', true)
  }
  return { byProduct, unattached }
}

export function createAppServer({
  appId = 'calvin-harness',
  appName = 'Calvin',
  publicDirs = [],
  demoKeysFile = null,
  env = process.env,
  settingsFile = null,
  settings = null,
  ritualsDir = null,
  learnedRitualsDir: learnedRitualsDirOpt = null,
  db = null,
  dbPath = null,
  localCodePlans = null,
  // Domain orchestrator class, injected by the app so infrastructure never imports domain.
  Orchestrator,
  // Domain foreman factory, injected the same way. Optional: without it no
  // proactive watchers start (e.g. tests that only exercise turns).
  createForeman = null,
  // Test seams for the foreman (fake clock, fake connectors, autoStart: false).
  foremanOptions = null,
  // Plain review-section labels ('blocking' → 'Needs your decision'), injected
  // by the app from the domain's lensLabel so infrastructure never imports domain.
  sectionLabel = null,
  // Test seam: a fake Claude Code adapter (listSessions/getSession/…) for the desk.
  harnessAdapter = null,
} = {}) {
  if (typeof Orchestrator !== 'function') throw new Error('createAppServer requires an Orchestrator class')
  // Calvin's own database: opened and migrated by the orchestrator process when
  // a path is configured (CALVIN_DB_PATH); tests pass an in-memory db.
  const database = db || (dbPath || env.CALVIN_DB_PATH ? openDatabase({ file: dbPath || env.CALVIN_DB_PATH }) : null)
  // One-time import of an existing desktop config.json (original kept, keys re-entered).
  const legacyImport = database && settingsFile ? importLegacyConfig({ legacyFile: settingsFile, db: database.db }) : null
  // Memory (temporal facts) and the FTS5 index of past sessions live in the
  // same database; the audit sink feeds ritual runs, decisions and turns into it.
  const memory = database ? createMemoryStore(database.db) : null
  const sessionSearch = database ? createSessionSearch(database.db) : null
  // Foreman event persistence: Calvin's database when configured, else memory.
  const foremanEvents = database ? createForemanStore(database.db) : createMemoryForemanStore()
  const audit = database
    ? {
        decision: (entry) => {
          const row = recordDecision(database.db, entry)
          try {
            sessionSearch?.index({ kind: 'decision', text: decisionSearchText(entry), ref: entry.targetRef || null })
          } catch {
            /* indexing is best effort */
          }
          return row
        },
        ritualStart: (entry) => {
          const id = startRitualRun(database.db, { ritualId: entry.ritualId, title: entry.title, modality: entry.modality })?.id || null
          if (id) {
            try {
              sessionSearch?.index({ kind: 'ritual', text: `Ritual started: ${entry.title}`, ref: id })
            } catch {
              /* indexing is best effort */
            }
          }
          return id
        },
        ritualUpdate: (entry) => {
          const row = updateRitualRun(database.db, entry.id, { stepIndex: entry.stepIndex, status: entry.status, modality: entry.modality })
          if (row && ['completed', 'stopped'].includes(entry.status)) {
            try {
              const title = entry.title || getRitualRun(database.db, entry.id)?.title || 'ritual'
              sessionSearch?.index({ kind: 'ritual', text: `Ritual ${entry.status}: ${title} (step ${Number(entry.stepIndex ?? row.stepIndex) + 1})`, ref: entry.id })
            } catch {
              /* indexing is best effort */
            }
          }
          return row
        },
      }
    : null
  const PORT = Number(env.PORT || 4177)
  const MCP_URL = env.CODEPLANS_MCP_URL || 'http://localhost:4123/api/mcp/voice/mcp'
  const VOICE_WS_URL = env.VOICE_WS_URL || `ws://localhost:${env.VOICE_PORT || 4180}`
  const ENV_API_KEY = (env.CODEPLANS_API_KEY || '').trim()
  const BUILTIN_RITUALS = loadRitualsFromDir(ritualsDir || env.CALVIN_RITUALS_DIR || null)
  // Rituals Calvin wrote itself live in userData (never the repo); a learned
  // ritual overrides a built-in with the same id.
  const LEARNED_DIR = learnedRitualsDirOpt || learnedRitualsDir({ env, settingsFile })
  const learnedRituals = createLearnedRitualStore({ dir: LEARNED_DIR })
  function allRituals() {
    let learned = []
    try {
      learned = learnedRituals.list()
    } catch {
      learned = []
    }
    const learnedIds = new Set(learned.map((r) => r.id))
    return [...BUILTIN_RITUALS.filter((r) => !learnedIds.has(r.id)), ...learned]
  }
  const RITUALS = BUILTIN_RITUALS
  const DEMO_MODE = Boolean(demoKeysFile)
  const keyEntries = DEMO_MODE ? loadKeyEntries(demoKeysFile) : []
  const store = settings || new SettingsStore({ filePath: settingsFile, env })
  const VOICE_HTTP_URL = (env.VOICE_HTTP_URL || `http://127.0.0.1:${env.VOICE_PORT || 4180}`).replace(/\/$/, '')
  // Loopback keychain endpoint provided by the desktop shell (Electron
  // safeStorage). Absent in dev/browser mode, where keys stay in config.json.
  const SECRETS_URL = String(env.CALVIN_SECRETS_URL || '').replace(/\/$/, '')
  const SECRETS_TOKEN = env.CALVIN_SECRETS_TOKEN || ''
  async function keychainPut(name, value) {
    if (!SECRETS_URL) return false
    try {
      const res = await fetch(`${SECRETS_URL}/secrets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRETS_TOKEN}` },
        body: JSON.stringify({ name, value }),
      })
      return res.ok
    } catch {
      return false
    }
  }
  async function keychainGet(name) {
    if (!SECRETS_URL) return null
    try {
      const res = await fetch(`${SECRETS_URL}/secrets/${encodeURIComponent(name)}`, { headers: { Authorization: `Bearer ${SECRETS_TOKEN}` } })
      if (!res.ok) return null
      const data = await res.json()
      return data?.value || null
    } catch {
      return null
    }
  }
  /** Settings with secrets resolved from the keychain when only a reference is stored. */
  async function resolvedInference() {
    const inf = store.inference
    if (!inf.apiKey && inf.apiKeyRef) {
      const value = await keychainGet('inference.apiKey')
      if (value) return { ...inf, apiKey: value }
    }
    return inf
  }
  async function resolvedAccount() {
    const account = store.account
    const out = { ...account }
    if (!out.apiKey && out.apiKeyRef) {
      const value = await keychainGet('codeplans.apiKey')
      if (value) out.apiKey = value
    }
    if (!out.writeApiKey && out.writeApiKeyRef) {
      const value = await keychainGet('codeplans.writeApiKey')
      if (value) out.writeApiKey = value
    }
    return out
  }
  /** Build the configured inference provider from the settings store (env fallback). */
  async function currentInferenceProvider(overrides = null) {
    const inf = await resolvedInference()
    const merged = overrides ? { ...inf, ...overrides, enabled: true } : inf
    if (overrides && !overrides.apiKey && merged.apiKey === undefined) merged.apiKey = inf.apiKey
    return createInferenceProvider(merged, { env })
  }

  /** @type {Map<string, { orchestrator: Orchestrator, user: object, apiKey: string }>} */
  const sessions = new Map()

  function publicUsers() {
    const users = keyEntries.map(({ id, name, role, email }) => ({ id, name, role, email }))
    if (ENV_API_KEY) {
      users.push({
        id: 'api-key',
        name: env.CODEPLANS_USER_NAME || 'API key user',
        role: 'API key session',
        email: env.CODEPLANS_USER_EMAIL || null,
      })
    }
    return users
  }

  async function serveStatic(res, urlPath) {
    const rel = urlPath === '/' ? '/index.html' : urlPath
    const clean = path.normalize(rel).replace(/^(\.\.[/\\])+/, '')
    for (const dir of publicDirs) {
      const filePath = path.join(dir, clean)
      if (!filePath.startsWith(dir)) continue
      try {
        const info = await stat(filePath)
        if (!info.isFile()) continue
        const data = await readFile(filePath)
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        })
        res.end(data)
        return
      } catch {
        /* try the next dir */
      }
    }
    sendJson(res, 404, { error: 'Not found' })
  }

  async function handleApi(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/api/config') {
      const redacted = store.redacted()
      const users = DEMO_MODE
        ? publicUsers()
        : redacted.configured
          ? [{ id: 'api-key', name: redacted.account.name || 'CodePlans user', role: 'API key session', email: redacted.account.email || null }]
          : []
      return sendJson(res, 200, {
        appId,
        appName,
        mcpUrl: DEMO_MODE ? MCP_URL : redacted.account.mcpUrl || MCP_URL,
        voiceUrl: VOICE_WS_URL,
        inference: describeInference(store.inference),
        voice: { ...store.voice, label: voiceLabel(store.voice.voice) },
        users,
        hasKeysFile: keyEntries.length > 0,
        demoMode: DEMO_MODE,
        needsSetup: !DEMO_MODE && !redacted.configured,
        foreman: store.foreman,
        // Spec registries: CodePlans works today; the rest are shown as coming soon.
        registry: redacted.registry,
        registries: redacted.registries,
        rituals: allRituals().map((r) => ({ id: r.id, title: r.title, role: r.role, description: r.description, steps: r.steps.length, learned: Boolean(r.learned) })),
      })
    }

    // Memory: temporal facts in force (user + project), editable in Settings.
    if (req.method === 'GET' && url.pathname === '/api/memory') {
      if (!memory) return sendJson(res, 503, { ok: false, error: 'No database is configured' })
      const scope = url.searchParams.get('scope')
      const projectId = url.searchParams.get('projectId')
      const facts = memory.list({ scope: MEMORY_SCOPES.includes(scope) ? scope : null, projectId: projectId || null, includeClosed: false })
      // Closed facts (superseded or forgotten) for "What we believed before".
      const history = memory
        .list({ scope: MEMORY_SCOPES.includes(scope) ? scope : null, projectId: projectId || null, includeClosed: true })
        .filter((f) => f.validTo)
      return sendJson(res, 200, { ok: true, facts, history, caps: MEMORY_CAPS })
    }
    if (req.method === 'POST' && url.pathname === '/api/memory') {
      if (!memory) return sendJson(res, 503, { ok: false, error: 'No database is configured' })
      const body = await readBody(req)
      const text = String(body.text || '').trim()
      if (!text) return sendJson(res, 400, { ok: false, error: 'Memory text is required' })
      const scope = body.scope === 'project' ? 'project' : 'user'
      const projectId = scope === 'project' ? body.projectId || getActiveProject(database.db)?.id || null : null
      const result = memory.remember({ scope, projectId, text, sourceKind: 'turn', sourceRef: 'settings' })
      if (!result.ok) return sendJson(res, result.reason === 'cap' ? 409 : 400, { ok: false, error: result.error, reason: result.reason || null, caps: MEMORY_CAPS })
      return sendJson(res, 200, { ok: true, fact: result.fact, superseded: result.superseded || null, facts: memory.list({ includeClosed: false }), caps: MEMORY_CAPS })
    }
    const memoryIdMatch = url.pathname.match(/^\/api\/memory\/([^/]+)$/)
    if (memoryIdMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
      if (!memory) return sendJson(res, 503, { ok: false, error: 'No database is configured' })
      const id = decodeURIComponent(memoryIdMatch[1])
      if (req.method === 'PATCH') {
        const body = await readBody(req)
        const edited = memory.edit({ id, text: body.text })
        if (!edited.ok) return sendJson(res, edited.reason === 'not_found' ? 404 : 400, { ok: false, error: edited.error || 'Memory not found' })
        return sendJson(res, 200, { ok: true, fact: edited.fact, facts: memory.list({ includeClosed: false }), caps: MEMORY_CAPS })
      }
      const forgotten = memory.forget({ id })
      if (!forgotten.ok) return sendJson(res, 404, { ok: false, error: 'Memory not found' })
      return sendJson(res, 200, { ok: true, facts: memory.list({ includeClosed: false }), caps: MEMORY_CAPS })
    }

    // Proactive foreman: poll for a queued event that is safe to surface, and
    // claim it (turning it into the session's pending offer + card).
    if (req.method === 'GET' && url.pathname === '/api/foreman/pending') {
      const sid = url.searchParams.get('sessionId')
      const session = sid ? sessions.get(sid) : [...sessions.values()].at(-1)
      const enabled = store.foreman.enabled
      if (!session || !session.foreman || !enabled) return sendJson(res, 200, { enabled, pending: null })
      const pending = session.foreman.peekPending()
      return sendJson(res, 200, {
        enabled,
        pending: pending
          ? { id: pending.id, kind: pending.kind, ref: pending.ref, question: pending.question, speak: pending.speak, title: pending.title, meta: pending.meta, body: pending.body }
          : null,
      })
    }
    if (req.method === 'POST' && url.pathname === '/api/foreman/claim') {
      const body = await readBody(req)
      const session = body.sessionId ? sessions.get(body.sessionId) : [...sessions.values()].at(-1)
      if (!session) return sendJson(res, 404, { error: 'Session not found — start a session first' })
      if (!session.foreman) return sendJson(res, 200, { offer: null })
      const event = session.foreman.claim()
      if (!event) return sendJson(res, 200, { offer: null })
      const presented = session.orchestrator.presentForemanOffer(event)
      if (!presented) {
        // The session became busy between the gate check and presenting: keep
        // the event queued for the next quiet moment.
        session.foreman.requeue(event.id)
        return sendJson(res, 200, { offer: null })
      }
      return sendJson(res, 200, { offer: presented.offer, card: presented.card })
    }

    // Harness detection for the wizard and settings: is Claude Code on PATH?
    if (req.method === 'GET' && url.pathname === '/api/harness/detect') {
      const probe = spawnSync('which', ['claude'], { encoding: 'utf8' })
      const found = probe.status === 0 && String(probe.stdout || '').trim()
      return sendJson(res, 200, {
        harness: 'claude-code',
        available: Boolean(found),
        path: found ? String(probe.stdout).trim() : null,
        detail: found ? `Claude Code found at ${String(probe.stdout).trim()}` : 'Claude Code was not found on PATH — install it or connect it in Settings.',
      })
    }

    // Local CodePlans setup: install the pinned release, start it, create the
    // account + key + first product (no terminal). Needs a configured runtime.
    if (req.method === 'POST' && url.pathname === '/api/local-codeplans/setup') {
      if (!localCodePlans) {
        return sendJson(res, 503, { ok: false, error: 'The local CodePlans runtime is not configured in this build — connect an existing CodePlans instead.' })
      }
      const body = await readBody(req)
      try {
        const started = await localCodePlans.start({ port: body.port || 4123 })
        const boot = await localCodePlans.bootstrapInstance({ projectName: body.projectName || 'My first project' })
        return sendJson(res, 200, { ok: true, ...started, ...boot })
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err?.message || String(err) })
      }
    }

    // Project registry (the wizard's first step and settings).
    if (req.method === 'GET' && url.pathname === '/api/projects') {
      if (!database) return sendJson(res, 200, { projects: [], active: null })
      return sendJson(res, 200, { projects: listProjects(database.db), active: getActiveProject(database.db) })
    }
    if (req.method === 'POST' && url.pathname === '/api/projects') {
      if (!database) return sendJson(res, 503, { ok: false, error: 'No database is configured' })
      const body = await readBody(req)
      const name = String(body.name || '').trim()
      if (!name) return sendJson(res, 400, { ok: false, error: 'Project name is required' })
      const project = upsertProject(database.db, {
        id: body.id || undefined,
        name,
        repoPath: String(body.repoPath || '').trim(),
        registryProductId: body.registryProductId || undefined,
        codeHostRepo: body.codeHostRepo || undefined,
        active: body.active === undefined ? true : Boolean(body.active),
      })
      if (project.active) setActiveProject(database.db, project.id)
      return sendJson(res, 200, { ok: true, project, active: getActiveProject(database.db) })
    }

    // Registry products for the "Pick a product" step and the product page:
    // the registry's products with their 5 most recent specs and plans, plus
    // the local repository folder stored against each product id.
    if (req.method === 'GET' && url.pathname === '/api/products') {
      const account = await resolvedAccount()
      const key = String(account.apiKey || '').trim()
      const mcpUrl = account.mcpUrl || MCP_URL
      let products = []
      if (key && (account.mcpUrl || account.url)) {
        try {
          const voice = new CodePlansClient({ url: mcpUrl, apiKey: key })
          const raw = await voice.callTool('list_products', {})
          const list = Array.isArray(raw) ? raw : raw?.items || raw?.products || []
          const full = new CodePlansClient({ url: mcpUrl.replace(/\/api\/mcp\/voice\/mcp$/, '/api/mcp/mcp'), apiKey: key, timeoutMs: 8000 })
          const recent = (arr, n = 5) =>
            [...(Array.isArray(arr) ? arr : [])]
              .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))
              .slice(0, n)
          for (const p of list) {
            if (!p || !(p.id || p.slug)) continue
            let specs = []
            let plans = []
            try {
              const res = await full.callTool('list_specs', p.id ? { productId: p.id } : {})
              specs = res?.items || res?.specs || (Array.isArray(res) ? res : [])
            } catch {
              specs = []
            }
            try {
              const res = await full.callTool('list_code_plans', p.id ? { productId: p.id } : {})
              plans = Array.isArray(res) ? res : res?.items || res?.plans || []
            } catch {
              plans = []
            }
            products.push({
              id: p.id || null,
              name: p.name || p.slug || 'Product',
              slug: p.slug || null,
              description: p.description || null,
              specs: recent(specs).map((x) => ({ id: x.id || null, title: x.title || 'Untitled', version: x.version ?? null, status: x.status || null, updatedAt: x.updatedAt || null })),
              plans: recent(plans).map((x) => ({ id: x.id || null, title: x.title || 'Untitled', revision: x.revision ?? null, status: x.status || null, updatedAt: x.updatedAt || null })),
            })
          }
        } catch {
          products = []
        }
      }
      const folders = readProductFolders(database?.db || null, products)
      return sendJson(res, 200, {
        products: products.map((p) => ({ ...p, folder: (p.id && folders.byProduct[p.id]) || '' })),
        folders: folders.byProduct,
        unattached: folders.unattached,
      })
    }
    if (req.method === 'PUT' && url.pathname === '/api/products/folder') {
      if (!database) return sendJson(res, 503, { ok: false, error: 'No database is configured' })
      const body = await readBody(req)
      const productId = String(body.productId || '').trim()
      if (!productId) return sendJson(res, 400, { ok: false, error: 'productId is required' })
      const current = getSetting(database.db, 'productFolders') || {}
      const next = { ...current }
      const repoPath = String(body.repoPath || '').trim()
      if (repoPath) next[productId] = repoPath
      else delete next[productId]
      setSetting(database.db, 'productFolders', next)
      return sendJson(res, 200, { ok: true, folders: next })
    }

    // Desk snapshot for the v3 UI: the review queue with plain section labels
    // and running flags, coding agent sessions, today's records, the pending
    // proactive offer, connection health and the project registry.
    if (req.method === 'GET' && url.pathname === '/api/desk') {
      const sid = url.searchParams.get('sessionId')
      const session = sid ? sessions.get(sid) : [...sessions.values()].at(-1) || null
      if (sid && !session) return sendJson(res, 404, { error: 'Session not found — start a session first' })
      const redacted = store.redacted()
      const desk = await buildDesk({
        session,
        database,
        store,
        configured: DEMO_MODE || Boolean(redacted.configured),
        voiceUrl: VOICE_HTTP_URL,
        sectionLabel: sectionLabel || defaultSectionLabel,
      })
      return sendJson(res, 200, desk)
    }

    // Past-session search for the History tab: read-only HTTP twin of the
    // model-led search_past_sessions tool.
    if (req.method === 'GET' && url.pathname === '/api/history') {
      const q = url.searchParams.get('q') || ''
      const limit = Number(url.searchParams.get('limit') || 10)
      return sendJson(res, 200, { ok: true, ...buildHistory({ sessionSearch, query: q, limit }) })
    }

    if (req.method === 'GET' && url.pathname === '/api/settings') {
      return sendJson(res, 200, store.redacted())
    }

    // Foreman settings: one switch turns every watcher off; the morning triage
    // time is a local 24-hour HH:MM. Watchers read the store each tick, so a
    // save takes effect immediately.
    if (req.method === 'PUT' && url.pathname === '/api/settings/foreman') {
      const body = await readBody(req)
      const patch = {}
      if (body.enabled !== undefined) patch.enabled = body.enabled === true
      if (body.morningTriageAt !== undefined) {
        const at = String(body.morningTriageAt || '').trim()
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_time', message: 'Morning triage time must be HH:MM (24-hour, e.g. 08:30).' } })
        }
        patch.morningTriageAt = at
      }
      store.updateForeman?.(patch)
      return sendJson(res, 200, { ok: true, foreman: store.foreman, settings: store.redacted() })
    }

    if (req.method === 'POST' && url.pathname === '/api/settings/account/test') {
      const body = await readBody(req)
      const stored = await resolvedAccount()
      const apiKey = String(body.apiKey || '').trim() || stored.apiKey
      const result = await testAccountConnection({
        url: body.url ?? stored.url ?? stored.mcpUrl,
        apiKey,
        name: body.name ?? stored.name,
        email: body.email ?? stored.email,
      })
      return sendJson(res, 200, result)
    }

    if (req.method === 'PUT' && url.pathname === '/api/settings/account') {
      const body = await readBody(req)
      const norm = normalizeAccountUrl(body.url)
      if (!norm.ok) return sendJson(res, 400, { ok: false, error: { code: norm.code, message: norm.message } })
      const stored = await resolvedAccount()
      const apiKey = String(body.apiKey || '').trim() || stored.apiKey
      if (!apiKey) return sendJson(res, 400, { ok: false, error: { code: 'missing_key', message: 'Enter a CodePlans API key (cpk_…).' } })
      if (!apiKey.startsWith('cpk_')) {
        return sendJson(res, 400, { ok: false, error: { code: 'invalid_key_format', message: 'CodePlans API keys start with cpk_.' } })
      }
      const name = String(body.name ?? stored.name ?? '').trim()
      const email = String(body.email ?? stored.email ?? '').trim()
      // Move the review key into the OS keychain at save time when the desktop
      // shell exposes it; config.json then only keeps a reference.
      const toKeychain = await keychainPut('codeplans.apiKey', apiKey)
      const accountPatch = toKeychain
        ? { url: norm.url, mcpUrl: norm.mcpUrl, apiKey: '', apiKeyRef: 'secret:codeplans.apiKey', name, email }
        : { url: norm.url, mcpUrl: norm.mcpUrl, apiKey, apiKeyRef: null, name, email }
      // The author-scoped write key (optional here; writes stay off without it).
      const writeInput = typeof body.writeApiKey === 'string' ? body.writeApiKey.trim() : ''
      if (writeInput) {
        if (!writeInput.startsWith('cpk_')) return sendJson(res, 400, { ok: false, error: { code: 'invalid_key_format', message: 'CodePlans API keys start with cpk_.' } })
        const writeToKeychain = await keychainPut('codeplans.writeApiKey', writeInput)
        Object.assign(
          accountPatch,
          writeToKeychain
            ? { writeApiKey: '', writeApiKeyRef: 'secret:codeplans.writeApiKey' }
            : { writeApiKey: writeInput, writeApiKeyRef: null },
        )
      } else if (body.clearWriteApiKey === true) {
        Object.assign(accountPatch, { writeApiKey: '', writeApiKeyRef: null })
      } else {
        Object.assign(accountPatch, { writeApiKey: stored.writeApiKey || '', writeApiKeyRef: stored.writeApiKeyRef || null })
      }
      store.updateAccount(accountPatch)
      // Best-effort reachability check + identity resolution; the account is saved either way.
      const test = await testAccountConnection({ url: norm.url, apiKey, name, email })
      let identity = null
      if (test.ok) {
        identity = test.identity
        if ((!name && identity.name) || (!email && identity.email)) {
          store.updateAccount({ ...accountPatch, name: name || identity.name || '', email: email || identity.email || '' })
        }
      }
      return sendJson(res, 200, {
        ok: true,
        reachable: test.ok,
        identity,
        ...(test.ok ? {} : { warning: test.error }),
        settings: store.redacted(),
      })
    }

    if (req.method === 'POST' && url.pathname === '/api/settings/account/signout') {
      store.signOutAccount()
      if (!DEMO_MODE) {
        for (const session of sessions.values()) session.foreman?.stop()
        sessions.clear()
      }
      return sendJson(res, 200, { ok: true, settings: store.redacted() })
    }

    if (req.method === 'PUT' && url.pathname === '/api/settings/inference') {
      const body = await readBody(req)
      const provider = ['openai-compatible', 'anthropic', 'openai', 'fireworks', 'nexus'].includes(body.provider) ? body.provider : 'bundled-mlx'
      const presetRaw = typeof body.preset === 'string' ? body.preset.trim().toLowerCase() : ''
      const preset = provider === 'openai-compatible' && ['ollama', 'lmstudio', 'llamacpp', 'custom'].includes(presetRaw) ? presetRaw : null
      if (provider === 'openai-compatible' && !preset) {
        return sendJson(res, 400, { ok: false, error: { code: 'invalid_preset', message: 'Choose a preset: ollama, lmstudio, llamacpp or custom.' } })
      }
      const baseUrl = typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim().replace(/\/$/, '') : null
      if (provider === 'openai-compatible' && preset === 'custom' && !baseUrl) {
        return sendJson(res, 400, { ok: false, error: { code: 'missing_base_url', message: 'Enter the base URL of your OpenAI-compatible server (for example http://localhost:8080/v1).' } })
      }
      const patch = {
        enabled: body.enabled === true,
        provider,
        preset,
        model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
        baseUrl,
        apiKey: typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : null,
        timeoutMs: body.timeoutMs === undefined ? undefined : Number(body.timeoutMs),
        // null = default tier for the provider/model; 'routed' | 'model-led' overrides it.
        tier: body.tier === undefined ? undefined : body.tier === 'routed' || body.tier === 'model-led' ? body.tier : null,
      }
      // Keep the stored model when the client did not send one — unless the
      // provider changed, in which case fall back to the new provider's default model.
      const providerChanged = store.inference.provider !== provider
      if (patch.model === undefined && !providerChanged) delete patch.model
      if (patch.timeoutMs === undefined || !Number.isFinite(patch.timeoutMs)) delete patch.timeoutMs
      if (patch.tier === undefined) delete patch.tier
      // A new key goes into the OS keychain at save time (when available);
      // config.json keeps only the reference. Without a keychain the key stays.
      if (patch.apiKey) {
        const stored = await keychainPut('inference.apiKey', patch.apiKey)
        if (stored) {
          patch.apiKey = null
          patch.apiKeyRef = 'secret:inference.apiKey'
        } else {
          patch.apiKeyRef = null
        }
      } else {
        delete patch.apiKey
      }
      store.updateInference(patch)
      // Apply immediately to existing sessions.
      const providerInstance = await currentInferenceProvider()
      const inf = store.inference
      const tier = inf.tier || defaultTierFor({ provider: inf.provider, model: inf.model })
      for (const session of sessions.values()) {
        session.orchestrator.inference = providerInstance
        session.orchestrator.tier = tier
      }
      return sendJson(res, 200, { ok: true, settings: store.redacted(), inference: describeInference(store.inference) })
    }

    if (req.method === 'GET' && url.pathname === '/api/settings/voice/options') {
      return sendJson(res, 200, {
        voices: KOKORO_VOICES,
        languages: SUPPORTED_LANGUAGES,
        speed: { min: SPEED_MIN, max: SPEED_MAX, default: SPEED_DEFAULT },
        current: store.voice,
      })
    }

    if (req.method === 'PUT' && url.pathname === '/api/settings/voice') {
      const body = await readBody(req)
      const patch = {}
      if (body.voice !== undefined) {
        if (!VALID_VOICE_IDS.has(String(body.voice))) {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_voice', message: `Unknown voice "${body.voice}". Choose one of: ${KOKORO_VOICES.map((v) => v.id).join(', ')}.` } })
        }
        patch.voice = String(body.voice)
      }
      if (body.speed !== undefined) {
        const speed = Number(body.speed)
        if (!Number.isFinite(speed)) return sendJson(res, 400, { ok: false, error: { code: 'invalid_speed', message: `Speed must be a number between ${SPEED_MIN} and ${SPEED_MAX}.` } })
        patch.speed = Math.min(SPEED_MAX, Math.max(SPEED_MIN, speed))
      }
      if (body.language !== undefined) {
        if (String(body.language) !== 'en') {
          return sendJson(res, 400, { ok: false, error: { code: 'unsupported_language', message: 'Only English is supported for speech recognition right now; more languages are planned.' } })
        }
        patch.language = 'en'
      }
      const voice = store.updateVoice(patch)
      // Apply to the speech service immediately (best effort: text-only mode has no speech service).
      let speechServiceUpdated = false
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 2000)
        try {
          const res2 = await fetch(`${VOICE_HTTP_URL}/voice/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ voice: voice.voice, speed: voice.speed, language: voice.language }),
            signal: controller.signal,
          })
          speechServiceUpdated = res2.ok
        } finally {
          clearTimeout(timer)
        }
      } catch {
        /* speech service not running */
      }
      return sendJson(res, 200, { ok: true, voice: { ...voice, label: voiceLabel(voice.voice) }, settings: store.redacted(), speechServiceUpdated })
    }

    if (req.method === 'POST' && url.pathname === '/api/settings/voice/preview') {
      const body = await readBody(req)
      const current = store.voice
      const voice = body.voice && VALID_VOICE_IDS.has(String(body.voice)) ? String(body.voice) : current.voice
      const speed = Number.isFinite(Number(body.speed)) ? Math.min(SPEED_MAX, Math.max(SPEED_MIN, Number(body.speed))) : current.speed
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 20000)
        try {
          const upstream = await fetch(`${VOICE_HTTP_URL}/tts/preview`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ voice, speed, text: typeof body.text === 'string' ? body.text : undefined }),
            signal: controller.signal,
          })
          if (!upstream.ok) {
            let detail = `HTTP ${upstream.status}`
            try {
              const err = await upstream.json()
              if (err?.detail) detail = err.detail
            } catch {
              /* ignore */
            }
            return sendJson(res, 503, { ok: false, error: `Voice preview failed: ${detail}` })
          }
          const audio = Buffer.from(await upstream.arrayBuffer())
          res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': audio.length, 'Cache-Control': 'no-store' })
          res.end(audio)
          return
        } finally {
          clearTimeout(timer)
        }
      } catch {
        return sendJson(res, 503, { ok: false, error: 'The speech service is not reachable — start it (or the desktop app) to preview voices.' })
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/settings/inference/probe') {
      const body = await readBody(req)
      const provider = await currentInferenceProvider(body)
      if (!provider) return sendJson(res, 200, { ok: false, detail: 'Inference provider is not configured (a base URL or model may be missing).' })
      try {
        const probe = await provider.probe()
        return sendJson(res, 200, { ok: Boolean(probe?.ok), detail: probe?.detail || '', version: probe?.version || null })
      } catch (err) {
        return sendJson(res, 200, { ok: false, detail: err?.message || String(err) })
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/settings/inference/models') {
      const body = await readBody(req)
      const provider = await currentInferenceProvider(body)
      if (!provider) return sendJson(res, 200, { ok: false, error: 'Inference provider is not configured (a base URL may be missing).', models: [] })
      try {
        const models = await provider.listModels()
        return sendJson(res, 200, { ok: true, models })
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: err?.message || String(err), models: [] })
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/settings/inference/test') {
      const body = await readBody(req)
      const provider = await currentInferenceProvider(body)
      if (!provider) return sendJson(res, 200, { ok: false, error: 'Inference provider is not configured (a base URL or model may be missing).' })
      const sampleUtterance = 'Give me a quick overview of my workload'
      const sampleContext = { user: null, lens: 'developer', lenses: ['developer', 'code_owner', 'architect', 'eng_manager'], product: null, asset: null, focusReview: null, lastList: [], pendingConfirmation: false }
      const template = 'You have 2 items that need you and 1 plan in flight.'
      try {
        // Cloud providers (model-led) do not expose the routed route/respond API:
        // the sample test is a one-shot tool-less chat call.
        if (typeof provider.chatWithTools === 'function' && typeof provider.route !== 'function') {
          // `out`, not `res` — the HTTP response is also called `res` here, and
          // shadowing it made the sample test fail with "res.writeHead is not a
          // function" on every cloud (model-led) provider.
          const out = await provider.chatWithTools({ messages: [{ role: 'user', content: sampleUtterance }], tools: [], maxTokens: 120 })
          return sendJson(res, 200, { ok: true, model: provider.model, route: { ok: true, intent: 'model-led', confidence: 1, reason: 'model-led provider' }, speech: out.content || '', humanized: true })
        }
        const route = await provider.route({ utterance: sampleUtterance, context: sampleContext })
        const checked = validateInferredRoute(route, { lenses: sampleContext.lenses })
        let speech = template
        let humanized = false
        try {
          const reply = await provider.respond({ utterance: sampleUtterance, intent: checked.ok ? checked.intent : 'my_work', templateSpeech: template, detail: '', state: { lens: 'developer' } })
          const accepted = acceptHumanizedSpeech(reply?.speech)
          if (accepted) {
            speech = accepted
            humanized = true
          }
        } catch {
          /* keep template speech */
        }
        return sendJson(res, 200, {
          ok: true,
          model: provider.model,
          route: { ok: checked.ok, intent: checked.ok ? checked.intent : route?.intent || null, confidence: checked.ok ? checked.confidence : route?.confidence ?? null, reason: checked.ok ? checked.reason || '' : checked.reason },
          speech,
          humanized,
        })
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: err?.message || String(err) })
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/session') {
      const body = await readBody(req)
      let user
      let apiKey
      if (body.userId === 'api-key') {
        if (DEMO_MODE) {
          if (!ENV_API_KEY) return sendJson(res, 404, { error: 'No API key configured (CODEPLANS_API_KEY)' })
          user = {
            name: env.CODEPLANS_USER_NAME || 'API key user',
            email: env.CODEPLANS_USER_EMAIL || null,
            role: 'API key session',
          }
          apiKey = ENV_API_KEY
        } else {
          const account = await resolvedAccount()
          if (!account.apiKey) return sendJson(res, 404, { error: 'No CodePlans account configured — open Settings to connect one' })
          user = {
            name: account.name || 'CodePlans user',
            email: account.email || null,
            role: 'API key session',
          }
          apiKey = account.apiKey
        }
      } else if (body.userId) {
        const entry = keyEntries.find((e) => e.id === body.userId)
        if (!entry) return sendJson(res, 404, { error: `Unknown demo user: ${body.userId}` })
        user = { name: entry.name, email: entry.email, userId: entry.userId, role: entry.role }
        apiKey = entry.key
      } else if (body.apiKey) {
        apiKey = String(body.apiKey).trim()
        if (!apiKey.startsWith('cpk_')) return sendJson(res, 400, { error: 'API keys start with cpk_' })
        user = { name: body.name || 'API key user', email: body.email || null, role: body.role || null }
      } else {
        return sendJson(res, 400, { error: 'Provide userId or apiKey' })
      }
      const sessionMcpUrl = DEMO_MODE ? MCP_URL : store.account.mcpUrl || MCP_URL
      const rawClient = new CodePlansClient({ url: sessionMcpUrl, apiKey })
      // The real Claude Code runner: headless CLI with permissionMode default.
      // It uses the user's Anthropic key (env or the keychain entry saved for Claude).
      const resolvedInf = await resolvedInference()
      const anthropicKey = env.ANTHROPIC_API_KEY || (resolvedInf.provider === 'anthropic' ? resolvedInf.apiKey || (await keychainGet('inference.apiKey')) : null)
      const harnessRunner = createClaudeRunner({ apiKey: anthropicKey || null })
      const harnessAdapterImpl = harnessAdapter || createTranscriptAdapter({ runner: harnessRunner })
      const harnessConnector = createClaudeCodeHarnessConnector({ adapter: harnessAdapterImpl, cwd: env.CALVIN_PROJECT_CWD || process.cwd() })
      // Queue rows carry `running: true` while a Claude Code session is still
      // working on them, so neither the review pass nor the engine can approve
      // a subject that is still being built (story fix 2).
      const taskBySession = () => {
        const map = new Map()
        if (!database) return map
        try {
          for (const ev of listForemanEvents(database.db)) {
            const task = ev?.payload?.task || ev?.payload?.title
            if (ev?.ref && task && (ev.kind === 'harness_finished' || ev.kind === 'handoff')) map.set(String(ev.ref), String(task))
          }
        } catch {
          /* best effort */
        }
        return map
      }
      const runningLabels = createRunningLabels({ harnessConnector, taskBySession })
      const client = {
        callTool: async (name, args) => {
          const res = await rawClient.callTool(name, args)
          if (name === 'get_review_queue') annotateQueueRows(res, await runningLabels())
          return res
        },
        listTools: () => rawClient.listTools(),
      }
      // Writes use /api/mcp/mcp with an author-scoped key (the write key saved
      // in Settings, else CODEPLANS_WRITE_API_KEY); the voice endpoint stays
      // review-only. The resolved account already prefers the stored key (and
      // resolves a keychain reference) over the launch-time env value.
      const accountForWrite = await resolvedAccount()
      const writeKey = String(accountForWrite.writeApiKey || '').trim()
      const writeUrl = env.CODEPLANS_WRITE_MCP_URL || sessionMcpUrl.replace(/\/api\/mcp\/voice\/mcp$/, '/api/mcp/mcp')
      const writeClient = writeKey ? new CodePlansClient({ url: writeUrl, apiKey: writeKey }) : null
      const connectorList = [createCodePlansRegistryConnector({ client, writeClient, url: sessionMcpUrl, writeUrl }), harnessConnector]
      if (env.GITHUB_TOKEN) connectorList.push(createGitHubCodeHostConnector({ token: env.GITHUB_TOKEN, repo: env.GITHUB_REPO || null }))
      const connectors = new ConnectorRegistry({ connectors: connectorList })
      const inf = store.inference
      const tier = inf.tier || defaultTierFor({ provider: inf.provider, model: inf.model })
      const orchestrator = new Orchestrator({
        client,
        user,
        inference: await currentInferenceProvider(),
        rituals: allRituals(),
        audit,
        connectors,
        tier,
        memory,
        sessionSearch,
        learnedRituals,
      })
      if (database) orchestrator.ctx.projectId = getActiveProject(database.db)?.id || null
      const sessionId = crypto.randomUUID()
      const session = { orchestrator, user, apiKey, createdAt: Date.now(), busy: false, foreman: null, harnessConnector, client }
      sessions.set(sessionId, session)
      // Verify the key works before handing back the session.
      try {
        await client.listTools()
      } catch (err) {
        sessions.delete(sessionId)
        return sendJson(res, 502, { error: `CodePlans connection failed: ${err?.message || err}` })
      }
      // Proactive foreman: one per session, sharing the persisted event store.
      // The quiet gate is the session itself: never surface an event while a
      // turn is running, a decision read-back or note is waiting, or another
      // foreman offer is active — the event stays queued for the next quiet
      // moment (a plain closing offer is superseded).
      if (typeof createForeman === 'function') {
        const defaults = {
          store: foremanEvents,
          now: () => Date.now(),
          settings: () => store.foreman,
          harness: harnessConnector,
          callTool: (name, args) => client.callTool(name, args),
          canSurface: () => {
            if (session.busy) return false
            const c = orchestrator.ctx
            return !c.pendingConfirmation && !c.awaitingNote && !c.foremanOffer
          },
        }
        const foreman = createForeman({ ...defaults, ...(foremanOptions || {}) })
        session.foreman = foreman
        orchestrator.foreman = foreman
        if (foremanOptions?.autoStart !== false) {
          try {
            foreman.start()
          } catch {
            /* the watcher must never break session start */
          }
        }
      }
      // Open the user's product/project so the breadcrumb never stays "No
      // project open" after CodePlans connects (best effort: a tool error
      // leaves the session usable).
      try {
        const rawProducts = await client.callTool('list_products', {})
        const products = Array.isArray(rawProducts) ? rawProducts : rawProducts?.products || []
        const first = products.find((p) => p && (p.id || p.slug)) || null
        if (first && !orchestrator.ctx.activeProduct) {
          orchestrator.ctx.activeProduct = { id: first.id || null, name: first.name || first.slug || 'Product', slug: first.slug || null, description: first.description || null }
          if (database && !getActiveProject(database.db)) {
            const project = upsertProject(database.db, { name: first.name || first.slug || 'Project', repoPath: '', active: true, registryProductId: first.id || undefined })
            setActiveProject(database.db, project.id)
            orchestrator.ctx.projectId = project.id
          }
        }
      } catch {
        /* opening the product is best effort */
      }
      // Beat 1: part-of-day hello + one sentence on the situation + the
      // "Since you last looked" card, built from the same desk snapshot.
      let greeting = { speech: buildGreeting({ name: user.name, timeZone: typeof body.timeZone === 'string' ? body.timeZone : null }), card: null }
      try {
        const redacted = store.redacted()
        const desk = await buildDesk({
          session,
          database,
          store,
          configured: DEMO_MODE || Boolean(redacted.configured),
          voiceUrl: VOICE_HTTP_URL,
          sectionLabel: sectionLabel || defaultSectionLabel,
        })
        greeting = buildSessionGreeting({ name: user.name, timeZone: typeof body.timeZone === 'string' ? body.timeZone : null, desk })
      } catch {
        /* keep the plain greeting when the desk can't be built */
      }
      return sendJson(res, 200, {
        sessionId,
        user,
        greeting: greeting.speech,
        greetingCard: greeting.card,
        state: orchestratorState(orchestrator),
      })
    }

    // One entry for every modality: voice transcript, typed text, card click.
    if (req.method === 'POST' && (url.pathname === '/api/turn' || url.pathname === '/api/utterance')) {
      const body = await readBody(req)
      const session = sessions.get(body.sessionId)
      if (!session) return sendJson(res, 404, { error: 'Session not found — start a session first' })
      // Typed input is first-class: keep internal newlines, only trim the ends.
      const text = String(body.text ?? '').trim()
      // Direct UI actions (Run a ritual, Exit, Resume, home) bypass the router/model.
      const direct = body.direct && typeof body.direct === 'object' && !Array.isArray(body.direct) ? body.direct : null
      if (!text && !direct) return sendJson(res, 400, { error: 'text is required' })
      // /api/utterance is the voice alias (the speech service posts there).
      const fallbackModality = url.pathname === '/api/utterance' ? 'voice' : 'text'
      const modality = ['voice', 'text', 'card'].includes(body.modality) ? body.modality : fallbackModality
      const actionId = typeof body.actionId === 'string' && body.actionId.trim() ? body.actionId.trim() : null
      // A running turn blocks the foreman from surfacing anything mid-turn.
      session.busy = true
      try {
        // Streaming mode (NDJSON): an "ack" line arrives as soon as the model-led
        // loop starts a tool, then the final "result" line — so the UI can speak
        // or show the acknowledgement while tools run.
        // Index each turn's text (the user's words + the spoken reply) in the
        // past-session search so "what did we decide about auth last week?" works.
        const indexTurn = (result) => {
          try {
            const reply = String(result?.spoken || result?.reply || '').trim()
            sessionSearch?.index({ kind: 'turn', text: `${text}\n${reply}`.trim(), ref: body.sessionId || null })
          } catch {
            /* indexing is best effort */
          }
        }
        if (body.stream === true) {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' })
          const writeLine = (obj) => {
            try {
              res.write(`${JSON.stringify(obj)}\n`)
            } catch {
              /* client went away */
            }
          }
          try {
            const result = await session.orchestrator.handle(text, { modality, actionId, onAck: (ackText) => writeLine({ type: 'ack', text: ackText }), ...(direct ? { direct } : {}) })
            indexTurn(result)
            writeLine({ type: 'result', result })
          } catch (err) {
            writeLine({ type: 'error', error: err?.message || String(err) })
          }
          res.end()
          return
        }
        const result = await session.orchestrator.handle(text, { modality, actionId, ...(direct ? { direct } : {}) })
        indexTurn(result)
        return sendJson(res, 200, result)
      } finally {
        session.busy = false
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/reset') {
      const body = await readBody(req)
      const session = sessions.get(body.sessionId)
      if (!session) return sendJson(res, 404, { error: 'Session not found' })
      session.orchestrator.reset()
      return sendJson(res, 200, { ok: true, state: orchestratorState(session.orchestrator) })
    }

    return sendJson(res, 404, { error: 'Not found' })
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url)
      if (req.method === 'GET') return await serveStatic(res, url.pathname)
      return sendJson(res, 405, { error: 'Method not allowed' })
    } catch (err) {
      sendJson(res, 500, { error: err?.message || 'Server error' })
    }
  })

  server.on('close', () => {
    for (const session of sessions.values()) session.foreman?.stop()
  })

  return { server, sessions, db: database, memory, sessionSearch, learnedRituals, legacyImport, foremanEvents, config: { appId, appName, port: PORT, mcpUrl: MCP_URL, voiceUrl: VOICE_WS_URL, demoMode: DEMO_MODE, rituals: BUILTIN_RITUALS, learnedRitualsDir: LEARNED_DIR, db: Boolean(database) } }
}
