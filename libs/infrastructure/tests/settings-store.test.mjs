import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_FOREMAN,
  DEFAULT_INFERENCE,
  DEFAULT_VOICE,
  SettingsStore,
  normalizeAccount,
  normalizeForeman,
  normalizeInference,
  normalizeVoice,
} from '../config/settings-store.mjs'

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-settings-test-'))
  return path.join(dir, 'config.json')
}

test('normalizeAccount trims fields and fills defaults', () => {
  assert.deepEqual(normalizeAccount(null), { url: '', mcpUrl: '', apiKey: '', apiKeyRef: null, writeApiKey: '', writeApiKeyRef: null, name: '', email: '' })
  const a = normalizeAccount({ url: ' https://cp.example.com ', apiKey: ' cpk_x ', name: ' Alex ', email: ' a@b.c ' })
  assert.equal(a.url, 'https://cp.example.com')
  assert.equal(a.apiKey, 'cpk_x')
  assert.equal(a.name, 'Alex')
})

test('normalizeInference and normalizeVoice clamp and default', () => {
  assert.deepEqual(normalizeInference({}), DEFAULT_INFERENCE)
  assert.equal(normalizeInference({ provider: 'bogus' }).provider, 'bundled-mlx')
  const inf = normalizeInference({ enabled: true, provider: 'openai-compatible', preset: 'Ollama', model: 'llama3', baseUrl: 'http://localhost:11434/v1/', timeoutMs: 5000 })
  assert.equal(inf.provider, 'openai-compatible')
  assert.equal(inf.preset, 'ollama')
  assert.equal(inf.baseUrl, 'http://localhost:11434/v1')
  assert.equal(inf.timeoutMs, 5000)
  assert.equal(normalizeInference({ enabled: 'yes' }).enabled, false, 'only boolean true enables')
  assert.equal(normalizeInference({ provider: 'openai-compatible', preset: 'bogus' }).preset, null)

  assert.deepEqual(normalizeVoice({}), DEFAULT_VOICE)
  assert.equal(normalizeVoice({ speed: 2 }).speed, 1.25)
  assert.equal(normalizeVoice({ speed: 0.1 }).speed, 0.8)
  assert.equal(normalizeVoice({ voice: 'bm_george', language: 'fr' }).language, 'en')
})

test('store reads env fallbacks and prefers stored values', () => {
  const file = tmpFile()
  const env = { CODEPLANS_MCP_URL: 'http://env/api/mcp/voice/mcp', CODEPLANS_API_KEY: 'cpk_env', CODEPLANS_USER_NAME: 'Env User', INFERENCE_ENABLED: '1', INFERENCE_MODEL: 'env-model', KOKORO_VOICE: 'bm_george' }
  const store = new SettingsStore({ filePath: file, env })
  let s = store.read()
  assert.equal(s.account.mcpUrl, 'http://env/api/mcp/voice/mcp')
  assert.equal(s.account.apiKey, 'cpk_env')
  assert.equal(s.inference.enabled, true)
  assert.equal(s.inference.model, 'env-model')
  assert.equal(s.voice.voice, 'bm_george')

  store.updateAccount({ url: 'https://cp.example.com', mcpUrl: 'https://cp.example.com/api/mcp/voice/mcp', apiKey: 'cpk_stored', name: 'Stored' })
  s = store.read()
  assert.equal(s.account.apiKey, 'cpk_stored')
  assert.equal(s.account.name, 'Stored')
  assert.equal(s.account.mcpUrl, 'https://cp.example.com/api/mcp/voice/mcp')
})

test('store persists with 0600, preserves unrelated config keys, and redacts the key', () => {
  const file = tmpFile()
  fs.writeFileSync(file, JSON.stringify({ nodePort: 4177, mcpUrl: 'http://legacy' }))
  const store = new SettingsStore({ filePath: file, env: {} })
  store.updateAccount({ url: 'https://cp.example.com', mcpUrl: 'https://cp.example.com/api/mcp/voice/mcp', apiKey: 'cpk_secret', name: 'Alex' })
  const stat = fs.statSync(file)
  assert.equal(stat.mode & 0o777, 0o600)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(raw.nodePort, 4177, 'desktop config keys survive')
  assert.equal(raw.account.apiKey, 'cpk_secret')

  const red = store.redacted()
  assert.equal(red.configured, true)
  assert.equal(red.account.hasApiKey, true)
  assert.equal(red.account.apiKey, 'cpk_…')
  assert.ok(!JSON.stringify(red).includes('cpk_secret'), 'raw key never appears in redacted settings')

  store.signOutAccount()
  const after = store.redacted()
  assert.equal(after.configured, false)
  assert.equal(after.needsSetup, true)
  assert.equal(after.account.hasApiKey, false)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).nodePort, 4177)
})

test('in-memory store works without a file', () => {
  const store = new SettingsStore({ filePath: null, env: {} })
  assert.equal(store.accountConfigured(), false)
  store.updateAccount({ url: 'https://cp.example.com', mcpUrl: 'https://cp.example.com/api/mcp/voice/mcp', apiKey: 'cpk_mem' })
  assert.equal(store.accountConfigured(), true)
  store.updateVoice({ voice: 'bm_george', speed: 1.1 })
  assert.equal(store.voice.voice, 'bm_george')
  assert.equal(store.voice.speed, 1.1)
  store.updateInference({ enabled: true, provider: 'openai-compatible', preset: 'ollama', model: 'llama3' })
  assert.equal(store.inference.provider, 'openai-compatible')
  assert.equal(store.inference.preset, 'ollama')
})

test('cloud providers get their own default model and are always model-led', () => {
  const anthropic = normalizeInference({ enabled: true, provider: 'anthropic', apiKey: 'sk-ant' })
  assert.equal(anthropic.model, 'claude-sonnet-5-5', 'never the bundled Qwen id')
  assert.equal(anthropic.tier, 'model-led')
  const openai = normalizeInference({ enabled: true, provider: 'openai', apiKey: 'sk-oai' })
  assert.equal(openai.model, 'gpt-5.2')
  assert.equal(openai.tier, 'model-led')
  // Even an explicit routed override is ignored for cloud providers.
  assert.equal(normalizeInference({ enabled: true, provider: 'anthropic', model: 'claude-opus-5-5', tier: 'routed' }).tier, 'model-led')
  assert.equal(normalizeInference({ enabled: true, provider: 'anthropic', model: 'claude-opus-5-5' }).model, 'claude-opus-5-5')
  // Local providers keep the bundled default and the routed override.
  assert.equal(normalizeInference({ provider: 'bundled-mlx' }).model, 'mlx-community/Qwen2.5-3B-Instruct-4bit')
  assert.equal(normalizeInference({ provider: 'bundled-mlx', tier: 'model-led' }).tier, 'model-led')
  assert.equal(normalizeInference({ provider: 'bundled-mlx' }).tier, null)
})

test('foreman settings (Offers experimental): default off, one switch on, HH:MM morning check-in time persisted and redacted', () => {
  // Default: on, 08:30 local time.
  assert.deepEqual(DEFAULT_FOREMAN, { enabled: false, morningTriageAt: '08:30' }, 'offers are off by default')
  assert.deepEqual(normalizeForeman({}), DEFAULT_FOREMAN)
  assert.equal(normalizeForeman({ enabled: true }).enabled, true)
  assert.equal(normalizeForeman({ enabled: 'yes' }).enabled, false, 'only boolean true turns it on')
  assert.equal(normalizeForeman({ enabled: false }).enabled, false)
  assert.equal(normalizeForeman({ morningTriageAt: '09:15' }).morningTriageAt, '09:15')
  assert.equal(normalizeForeman({ morningTriageAt: '25:00' }).morningTriageAt, '08:30', 'invalid time falls back')
  assert.equal(normalizeForeman({ morningTriageAt: '8:30' }).morningTriageAt, '08:30', 'must be zero-padded HH:MM')

  const file = tmpFile()
  const store = new SettingsStore({ filePath: file, env: {} })
  assert.deepEqual(store.foreman, DEFAULT_FOREMAN)
  const on = store.updateForeman({ enabled: true, morningTriageAt: '07:45' })
  assert.deepEqual(on, { enabled: true, morningTriageAt: '07:45' })
  assert.deepEqual(store.foreman, { enabled: true, morningTriageAt: '07:45' })
  assert.deepEqual(store.redacted().foreman, { enabled: true, morningTriageAt: '07:45' })
  // Persisted to the file and survives a new store instance.
  const reopened = new SettingsStore({ filePath: file, env: {} })
  assert.deepEqual(reopened.foreman, { enabled: true, morningTriageAt: '07:45' })
  // Unrelated config keys survive the write.
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).foreman.morningTriageAt, '07:45')
})
