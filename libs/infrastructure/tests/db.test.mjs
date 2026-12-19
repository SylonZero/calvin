import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  openDatabase,
  upsertProject,
  getProject,
  listProjects,
  setActiveProject,
  getActiveProject,
  upsertHarnessSession,
  listHarnessSessions,
  upsertConnectorConfig,
  listConnectorConfigs,
  getSetting,
  setSetting,
  getAllSettings,
  startRitualRun,
  updateRitualRun,
  listRitualRuns,
  recordDecision,
  listDecisions,
  secretRef,
  isSecretRef,
  importLegacyConfig,
  LEGACY_IMPORT_KEY,
} from '../db/index.mjs'

test('openDatabase applies migrations to an in-memory database', () => {
  const { db, close } = openDatabase()
  assert.deepEqual(getAllSettings(db), {})
  assert.deepEqual(listProjects(db), [])
  close()
})

test('openDatabase creates and migrates a file database and reopens it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-db-test-'))
  const file = path.join(dir, 'nested', 'calvin.db')
  const first = openDatabase({ file })
  setSetting(first.db, 'hello', { world: 1 })
  first.close()
  const second = openDatabase({ file })
  assert.deepEqual(getSetting(second.db, 'hello'), { world: 1 })
  second.close()
})

test('projects: upsert, activate one at a time, list', () => {
  const { db, close } = openDatabase()
  const a = upsertProject(db, { name: 'Alpha', repoPath: '/repo/alpha' })
  const b = upsertProject(db, { name: 'Beta', repoPath: '/repo/beta' })
  assert.equal(getProject(db, a.id).name, 'Alpha')
  setActiveProject(db, a.id)
  assert.equal(getActiveProject(db).id, a.id)
  setActiveProject(db, b.id)
  assert.equal(getActiveProject(db).id, b.id)
  assert.equal(listProjects(db).filter((p) => p.active).length, 1)
  const updated = upsertProject(db, { id: a.id, name: 'Alpha 2', repoPath: '/repo/alpha' })
  assert.equal(updated.name, 'Alpha 2')
  assert.equal(updated.createdAt, a.createdAt)
  close()
})

test('connector configs and harness sessions round-trip', () => {
  const { db, close } = openDatabase()
  const p = upsertProject(db, { name: 'Alpha', repoPath: '/repo/alpha' })
  const cfg = upsertConnectorConfig(db, {
    kind: 'registry',
    provider: 'codeplans',
    projectId: p.id,
    config: { url: 'http://localhost:4123', apiKeyRef: secretRef('codeplans.apiKey') },
  })
  assert.equal(cfg.config.apiKeyRef, 'secret:codeplans.apiKey')
  assert.equal(isSecretRef(cfg.config.apiKeyRef), true)
  assert.equal(listConnectorConfigs(db, { kind: 'registry', projectId: p.id }).length, 1)
  upsertHarnessSession(db, { projectId: p.id, harness: 'claude-code', sessionId: 's-1', cwd: '/repo/alpha', status: 'running', summary: 'working' })
  const sessions = listHarnessSessions(db, p.id)
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].status, 'running')
  close()
})

test('ritual runs and decisions record modality and timestamps', () => {
  const { db, close } = openDatabase()
  const run = startRitualRun(db, { ritualId: 'spec-review', title: 'Spec review', modality: 'voice' })
  assert.equal(run.status, 'running')
  const updated = updateRitualRun(db, run.id, { stepIndex: 2, status: 'completed', modality: 'card' })
  assert.equal(updated.status, 'completed')
  assert.ok(updated.completedAt)
  assert.equal(listRitualRuns(db)[0].stepIndex, 2)

  const d = recordDecision(db, { kind: 'review_decision', summary: 'Recorded. Approved.', targetRef: 'API Gateway v2 contract', modality: 'voice', readback: 'Confirm: Approve…' })
  assert.equal(d.modality, 'voice')
  assert.ok(d.confirmedAt)
  assert.equal(listDecisions(db)[0].targetRef, 'API Gateway v2 contract')
  // Unknown modalities fall back to text rather than being stored raw.
  assert.equal(recordDecision(db, { summary: 'x', modality: 'telepathy' }).modality, 'text')
  close()
})

test('legacy config.json import: once, original kept, backup made, keys never copied', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-import-test-'))
  const legacyFile = path.join(dir, 'config.json')
  const original = {
    mcpUrl: 'http://localhost:4123/api/mcp/voice/mcp',
    account: { url: 'http://localhost:4123', name: 'Alex', email: 'alex@example.com', apiKey: 'cpk_SUPERSECRET' },
    inference: { enabled: true, provider: 'bundled-mlx', model: 'mlx-community/gemma-4-12B-it-OptiQ-4bit', apiKey: 'sk-secret' },
    voice: { voice: 'af_heart', speed: 1.1 },
    harness: false,
  }
  fs.writeFileSync(legacyFile, JSON.stringify(original, null, 2))
  const before = fs.readFileSync(legacyFile, 'utf8')
  const { db, close } = openDatabase()

  const res = importLegacyConfig({ legacyFile, db, now: '2026-12-19T21:30:00.000Z' })
  assert.equal(res.imported, true)
  assert.ok(res.fields.includes('account.url'))
  assert.ok(res.fields.includes('inference.model'))
  assert.deepEqual(res.skippedSecrets.sort(), ['account.apiKey', 'inference.apiKey'])
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), before, 'the original config.json is untouched')
  assert.equal(fs.existsSync(`${legacyFile}.pre-db`), true, 'a backup copy is kept')

  const settings = getAllSettings(db)
  assert.equal(settings.settings.account.url, 'http://localhost:4123')
  assert.equal(settings.settings.account.apiKey, undefined)
  assert.equal(settings.settings.inference.apiKey, undefined)
  assert.equal(settings.settings.inference.model, 'mlx-community/gemma-4-12B-it-OptiQ-4bit')
  assert.equal(settings.settings.voice.speed, 1.1)
  assert.equal(settings[LEGACY_IMPORT_KEY].sourcePath, legacyFile)
  // No secret value anywhere in the database file/rows.
  assert.equal(JSON.stringify(settings).includes('cpk_SUPERSECRET'), false)
  assert.equal(JSON.stringify(settings).includes('sk-secret'), false)

  // Idempotent: a second import does nothing.
  const again = importLegacyConfig({ legacyFile, db })
  assert.equal(again.imported, false)
  assert.equal(again.reason, 'already imported')
  close()
})

test('legacy import with no file is a no-op', () => {
  const { db, close } = openDatabase()
  const res = importLegacyConfig({ legacyFile: path.join(os.tmpdir(), 'does-not-exist-calvin.json'), db })
  assert.equal(res.imported, false)
  close()
})
