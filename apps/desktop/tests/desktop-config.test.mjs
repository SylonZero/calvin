import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_CONFIG, DEFAULT_INFERENCE, buildSidecarSpecs, configFile, ensureConfigFile, loadConfig } from '../lib/config.mjs'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cp-desktop-test-'))
}

test('ensureConfigFile writes defaults with 0600 and is idempotent', () => {
  const dir = tmpDir()
  const file = ensureConfigFile(dir)
  assert.equal(file, configFile(dir))
  const stat = fs.statSync(file)
  assert.equal(stat.mode & 0o777, 0o600)
  const content = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(content, DEFAULT_CONFIG)
  fs.writeFileSync(file, '{"nodePort": 5000}')
  ensureConfigFile(dir)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).nodePort, 5000, 'must not overwrite an existing file')
})

test('loadConfig merges over defaults and coerces ports', () => {
  const dir = tmpDir()
  fs.writeFileSync(configFile(dir), JSON.stringify({ nodePort: '5100', voicePort: 5200, apiKey: 'cpk_abc', voiceEnabled: false }))
  const cfg = loadConfig(dir)
  assert.equal(cfg.nodePort, 5100)
  assert.equal(cfg.voicePort, 5200)
  assert.equal(cfg.apiKey, 'cpk_abc')
  assert.equal(cfg.voiceEnabled, false)
  assert.equal(cfg.mcpUrl, DEFAULT_CONFIG.mcpUrl)
})

test('loadConfig falls back to defaults when the file is missing or malformed', () => {
  const dir = tmpDir()
  assert.deepEqual(loadConfig(dir), DEFAULT_CONFIG)
  fs.writeFileSync(configFile(dir), '{not json')
  assert.deepEqual(loadConfig(dir), DEFAULT_CONFIG)
})

test('buildSidecarSpecs wires dev sidecars and env', () => {
  const appRoot = '/repo/apps/desktop'
  const existing = new Set(['/repo/codeplans-local/local-api-keys.json', '/repo/services/voice/.venv/bin/python', '/repo/services/voice/server.py'])
  const config = { mcpUrl: 'http://localhost:4123/api/mcp/mcp', apiKey: 'cpk_key', nodePort: 4177, voicePort: 4180, voiceEnabled: true, userName: 'Sai' }
  const specs = buildSidecarSpecs({
    appRoot,
    execPath: '/Applications/Electron',
    config,
    env: { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: 'stale' },
    existsSync: (p) => existing.has(p),
  })
  assert.equal(specs.orchestrator.command, '/Applications/Electron')
  assert.deepEqual(specs.orchestrator.args, ['/repo/apps/calvin/src/server.mjs'])
  assert.equal(specs.orchestrator.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(specs.orchestrator.env.PORT, '4177')
  assert.equal(specs.orchestrator.env.CODEPLANS_MCP_URL, 'http://localhost:4123/api/mcp/mcp')
  assert.equal(specs.orchestrator.env.VOICE_WS_URL, 'ws://127.0.0.1:4180')
  assert.equal(specs.orchestrator.env.CODEPLANS_API_KEY, 'cpk_key')
  assert.equal(specs.orchestrator.env.CODEPLANS_USER_NAME, 'Sai')
  assert.equal(specs.orchestrator.env.CODEPLANS_KEYS_FILE, '/repo/codeplans-local/local-api-keys.json')

  assert.equal(specs.voice.command, '/repo/services/voice/.venv/bin/python')
  assert.deepEqual(specs.voice.args, ['/repo/services/voice/server.py'])
  assert.equal(specs.voice.env.VOICE_PORT, '4180')
  assert.equal(specs.voice.env.NODE_URL, 'http://127.0.0.1:4177')
  assert.equal(specs.voice.env.ELECTRON_RUN_AS_NODE, undefined, 'ELECTRON_RUN_AS_NODE must not leak to the Python sidecar')
  assert.equal(specs.urls.orchestrator, 'http://127.0.0.1:4177')
  assert.equal(specs.urls.voiceHealth, 'http://127.0.0.1:4180/health')
})

test('buildSidecarSpecs omits the voice sidecar when disabled or missing', () => {
  const appRoot = '/repo/apps/desktop'
  const base = { mcpUrl: 'http://x/api/mcp/mcp', apiKey: '', nodePort: 4177, voicePort: 4180, voiceEnabled: true }
  const disabled = buildSidecarSpecs({ appRoot, execPath: '/e', config: { ...base, voiceEnabled: false }, env: {}, existsSync: (p) => !p.includes('local-api-keys') })
  assert.equal(disabled.voice, null)
  assert.equal(disabled.orchestrator.env.CODEPLANS_API_KEY, undefined)
  assert.equal(disabled.orchestrator.env.CODEPLANS_KEYS_FILE, undefined, 'no keys file when it does not exist')

  const missing = buildSidecarSpecs({ appRoot, execPath: '/e', config: base, env: {}, existsSync: (p) => p.endsWith('server.mjs') })
  assert.equal(missing.voice, null)
})

test('loadConfig defaults inference off and merges an inference block', () => {
  const dir = tmpDir()
  assert.deepEqual(loadConfig(dir).inference, DEFAULT_INFERENCE)
  assert.equal(loadConfig(dir).inference.enabled, false)
  fs.writeFileSync(configFile(dir), JSON.stringify({ inference: { enabled: true, model: 'mlx-community/Qwen2.5-7B-Instruct-4bit' } }))
  const cfg = loadConfig(dir)
  assert.equal(cfg.inference.enabled, true)
  assert.equal(cfg.inference.model, 'mlx-community/Qwen2.5-7B-Instruct-4bit')
  fs.writeFileSync(configFile(dir), JSON.stringify({ inference: { enabled: 'yes' } }))
  assert.equal(loadConfig(dir).inference.enabled, false, 'only boolean true enables inference')
})

test('buildSidecarSpecs passes inference env to both sidecars when enabled', () => {
  const appRoot = '/repo/apps/desktop'
  const base = { mcpUrl: 'http://x/api/mcp/mcp', apiKey: '', nodePort: 4177, voicePort: 4180, voiceEnabled: true }
  const existing = new Set(['/repo/services/voice/.venv/bin/python', '/repo/services/voice/server.py'])

  const off = buildSidecarSpecs({ appRoot, execPath: '/e', config: { ...base, inference: { ...DEFAULT_INFERENCE, enabled: false } }, env: {}, existsSync: (p) => existing.has(p) })
  assert.equal(off.orchestrator.env.INFERENCE_ENABLED, undefined)
  assert.equal(off.voice.env.LOCAL_INFERENCE, undefined)

  const on = buildSidecarSpecs({
    appRoot,
    execPath: '/e',
    config: { ...base, inference: { ...DEFAULT_INFERENCE, enabled: true, model: 'mlx-community/Qwen2.5-3B-Instruct-4bit' } },
    env: {},
    existsSync: (p) => existing.has(p),
  })
  assert.equal(on.orchestrator.env.INFERENCE_ENABLED, undefined, 'not forced: orchestrator reads enabled from the settings file')
  assert.equal(on.orchestrator.env.INFERENCE_PROVIDER, 'bundled-mlx')
  assert.equal(on.orchestrator.env.INFERENCE_URL, 'http://127.0.0.1:4180')
  assert.equal(on.orchestrator.env.INFERENCE_MODEL, 'mlx-community/Qwen2.5-3B-Instruct-4bit')
  assert.equal(on.orchestrator.env.INFERENCE_TIMEOUT_MS, '20000')
  assert.equal(on.voice.env.LOCAL_INFERENCE, '1')
  assert.equal(on.voice.env.INFERENCE_MODEL, 'mlx-community/Qwen2.5-3B-Instruct-4bit')

  const forced = buildSidecarSpecs({
    appRoot,
    execPath: '/e',
    config: { ...base, inference: { ...DEFAULT_INFERENCE, enabled: true, forced: true } },
    env: {},
    existsSync: (p) => existing.has(p),
  })
  assert.equal(forced.orchestrator.env.INFERENCE_ENABLED, '1')
  assert.equal(forced.orchestrator.env.CALVIN_INFERENCE_OVERRIDE, '1')

  const openai = buildSidecarSpecs({
    appRoot,
    execPath: '/e',
    config: { ...base, inference: { ...DEFAULT_INFERENCE, enabled: true, provider: 'openai-compatible', preset: 'ollama', model: 'llama3', baseUrl: 'http://localhost:11434/v1', timeoutMs: 5000 } },
    env: {},
    existsSync: (p) => existing.has(p),
  })
  assert.equal(openai.orchestrator.env.INFERENCE_PROVIDER, 'openai-compatible')
  assert.equal(openai.orchestrator.env.INFERENCE_PRESET, 'ollama')
  assert.equal(openai.orchestrator.env.INFERENCE_BASE_URL, 'http://localhost:11434/v1')
  assert.equal(openai.orchestrator.env.INFERENCE_TIMEOUT_MS, '5000')
  assert.equal(openai.orchestrator.env.INFERENCE_URL, undefined)
  assert.equal(openai.voice.env.LOCAL_INFERENCE, undefined, 'bundled MLX only runs for the bundled-mlx provider')
})

test('loadConfig normalizes the inference provider block', () => {
  const dir = tmpDir()
  fs.writeFileSync(configFile(dir), JSON.stringify({ inference: { enabled: true, provider: 'openai-compatible', preset: 'Ollama', model: 'llama3', baseUrl: 'http://localhost:11434/v1/', timeoutMs: 5000 } }))
  const cfg = loadConfig(dir)
  assert.equal(cfg.inference.provider, 'openai-compatible')
  assert.equal(cfg.inference.preset, 'ollama')
  assert.equal(cfg.inference.baseUrl, 'http://localhost:11434/v1')
  assert.equal(cfg.inference.timeoutMs, 5000)
  fs.writeFileSync(configFile(dir), JSON.stringify({ inference: { enabled: true, provider: 'bogus', preset: 'nope' } }))
  const bad = loadConfig(dir)
  assert.equal(bad.inference.provider, 'bundled-mlx')
  assert.equal(bad.inference.preset, null)
})

test('loadConfig and buildSidecarSpecs pass through cloud providers including fireworks and nexus', () => {
  const dir = tmpDir()
  fs.writeFileSync(configFile(dir), JSON.stringify({ inference: { enabled: true, provider: 'fireworks', model: 'accounts/fireworks/models/kimi-k3p1-pro' } }))
  const cfg = loadConfig(dir)
  assert.equal(cfg.inference.provider, 'fireworks')
  assert.equal(cfg.inference.model, 'accounts/fireworks/models/kimi-k3p1-pro')
  const specs = buildSidecarSpecs({
    appRoot: '/repo/apps/desktop',
    execPath: '/e',
    config: { ...cfg, mcpUrl: 'http://x/api/mcp/mcp', apiKey: '' },
    env: {},
    secrets: { inferenceApiKey: 'fw_key' },
    existsSync: () => false,
  })
  assert.equal(specs.orchestrator.env.INFERENCE_PROVIDER, 'fireworks')
  assert.equal(specs.orchestrator.env.INFERENCE_API_KEY, 'fw_key')
  assert.equal(specs.orchestrator.env.INFERENCE_URL, undefined)
  assert.equal(specs.voice, null)
  fs.writeFileSync(configFile(dir), JSON.stringify({ inference: { enabled: true, provider: 'nexus' } }))
  assert.equal(loadConfig(dir).inference.provider, 'nexus')
})

test('buildSidecarSpecs resolves packaged resources', () => {
  const resourcesPath = '/Applications/App.app/Contents/Resources'
  const existing = new Set([
    `${resourcesPath}/app/apps/calvin/src/server.mjs`,
    `${resourcesPath}/voice/bin/codeplans-voice`,
    `${resourcesPath}/voice/server.py`,
  ])
  const specs = buildSidecarSpecs({
    appRoot: '/unused',
    isPackaged: true,
    resourcesPath,
    execPath: '/Applications/App.app/Contents/MacOS/App',
    config: { mcpUrl: 'https://cp/api/mcp/mcp', apiKey: '', nodePort: 4177, voicePort: 4180, voiceEnabled: true },
    env: {},
    existsSync: (p) => existing.has(p),
  })
  assert.deepEqual(specs.orchestrator.args, [`${resourcesPath}/app/apps/calvin/src/server.mjs`])
  assert.equal(specs.voice.command, `${resourcesPath}/voice/bin/codeplans-voice`)
  assert.deepEqual(specs.voice.args, [])
})

test('loadConfig normalizes the account block and legacy apiKey seeds it', () => {
  const dir = tmpDir()
  const cfg = loadConfig(dir)
  assert.deepEqual(cfg.account, { url: '', mcpUrl: '', apiKey: '', name: '', email: '' })

  fs.writeFileSync(configFile(dir), JSON.stringify({ apiKey: 'cpk_legacy', mcpUrl: 'https://legacy/api/mcp/mcp', userName: 'Legacy User' }))
  const legacy = loadConfig(dir)
  assert.equal(legacy.account.apiKey, 'cpk_legacy')
  assert.equal(legacy.account.mcpUrl, 'https://legacy/api/mcp/voice/mcp')
  assert.equal(legacy.account.name, 'Legacy User')

  fs.writeFileSync(configFile(dir), JSON.stringify({ account: { url: 'https://cp.example.com', apiKey: 'cpk_new', name: 'New' } }))
  const modern = loadConfig(dir)
  assert.equal(modern.account.apiKey, 'cpk_new')
  assert.equal(modern.account.mcpUrl, 'https://cp.example.com/api/mcp/voice/mcp', 'mcpUrl derived from url')
})

test('buildSidecarSpecs passes the settings file and account env to calvin; packaged has no demo keys', () => {
  const appRoot = '/repo/apps/desktop'
  const existing = new Set(['/repo/codeplans-local/local-api-keys.json', '/repo/services/voice/.venv/bin/python', '/repo/services/voice/server.py'])
  const config = {
    mcpUrl: 'http://localhost:4123/api/mcp/mcp',
    apiKey: '',
    account: { url: 'https://cp.example.com', mcpUrl: 'https://cp.example.com/api/mcp/voice/mcp', apiKey: 'cpk_acct', name: 'Alex', email: 'alex@example.com' },
    nodePort: 4177,
    voicePort: 4180,
    voiceEnabled: true,
  }
  const dev = buildSidecarSpecs({ appRoot, execPath: '/e', config, configFile: '/user/config.json', env: {}, existsSync: (p) => existing.has(p) })
  assert.equal(dev.orchestrator.env.CALVIN_SETTINGS_FILE, '/user/config.json')
  assert.equal(dev.orchestrator.env.CODEPLANS_API_KEY, 'cpk_acct')
  assert.equal(dev.orchestrator.env.CODEPLANS_MCP_URL, 'https://cp.example.com/api/mcp/voice/mcp')
  assert.equal(dev.orchestrator.env.CODEPLANS_USER_NAME, 'Alex')
  assert.equal(dev.orchestrator.env.CODEPLANS_USER_EMAIL, 'alex@example.com')
  assert.equal(dev.orchestrator.env.CODEPLANS_KEYS_FILE, '/repo/codeplans-local/local-api-keys.json', 'dev may pick up local demo keys')

  const resourcesPath = '/Applications/App.app/Contents/Resources'
  const packaged = buildSidecarSpecs({
    appRoot: '/unused',
    isPackaged: true,
    resourcesPath,
    execPath: '/Applications/App.app/Contents/MacOS/App',
    config,
    configFile: '/user/config.json',
    env: {},
    existsSync: (p) => existing.has(p) || p.startsWith(resourcesPath),
  })
  assert.equal(packaged.orchestrator.env.CODEPLANS_KEYS_FILE, undefined, 'packaged calvin ships no demo keys')
  assert.equal(packaged.orchestrator.env.CALVIN_SETTINGS_FILE, '/user/config.json')
})

test('voice settings: config normalization and env passthrough to the speech service', () => {
  const dir = tmpDir()
  const cfg = loadConfig(dir)
  assert.deepEqual(cfg.voice, { voice: 'af_heart', speed: 1.0, language: 'en' })
  fs.writeFileSync(configFile(dir), JSON.stringify({ voice: { voice: 'bm_george', speed: 1.4, language: 'fr' } }))
  const loaded = loadConfig(dir)
  assert.equal(loaded.voice.voice, 'bm_george')
  assert.equal(loaded.voice.speed, 1.25, 'speed clamped')
  assert.equal(loaded.voice.language, 'en', 'english only')

  const appRoot = '/repo/apps/desktop'
  const existing = new Set(['/repo/services/voice/.venv/bin/python', '/repo/services/voice/server.py'])
  const specs = buildSidecarSpecs({
    appRoot,
    execPath: '/e',
    config: { mcpUrl: 'http://x/api/mcp/mcp', apiKey: '', nodePort: 4177, voicePort: 4180, voiceEnabled: true, voice: { voice: 'bm_george', speed: 1.1, language: 'en' } },
    env: {},
    existsSync: (p) => existing.has(p),
  })
  assert.equal(specs.voice.env.KOKORO_VOICE, 'bm_george')
  assert.equal(specs.voice.env.KOKORO_SPEED, '1.1')
  assert.equal(specs.voice.env.VOICE_LANGUAGE, 'en')
  assert.equal(specs.orchestrator.env.VOICE_HTTP_URL, 'http://127.0.0.1:4180')
})

test('harness mode spawns calvin-harness in dev and is ignored when packaged', () => {
  const dir = tmpDir()
  assert.equal(loadConfig(dir).harness, false)
  fs.writeFileSync(configFile(dir), JSON.stringify({ harness: true }))
  assert.equal(loadConfig(dir).harness, true)
  fs.writeFileSync(configFile(dir), JSON.stringify({ harness: 'yes' }))
  assert.equal(loadConfig(dir).harness, false, 'only boolean true enables harness mode')

  const appRoot = '/repo/apps/desktop'
  const existing = new Set(['/repo/codeplans-local/local-api-keys.json', '/repo/services/voice/.venv/bin/python', '/repo/services/voice/server.py'])
  const base = { mcpUrl: 'http://localhost:4123/api/mcp/mcp', apiKey: '', nodePort: 4177, voicePort: 4180, voiceEnabled: true }
  const harness = buildSidecarSpecs({ appRoot, execPath: '/e', config: { ...base, harness: true }, env: {}, existsSync: (p) => existing.has(p) })
  assert.deepEqual(harness.orchestrator.args, ['/repo/apps/calvin-harness/src/server.mjs'])
  assert.equal(harness.orchestrator.env.CODEPLANS_KEYS_FILE, '/repo/codeplans-local/local-api-keys.json')
  assert.equal(harness.harness, true)

  const product = buildSidecarSpecs({ appRoot, execPath: '/e', config: base, env: {}, existsSync: (p) => existing.has(p) })
  assert.deepEqual(product.orchestrator.args, ['/repo/apps/calvin/src/server.mjs'])
  assert.equal(product.harness, false)

  const resourcesPath = '/Applications/App.app/Contents/Resources'
  const packaged = buildSidecarSpecs({
    appRoot: '/unused',
    isPackaged: true,
    resourcesPath,
    execPath: '/e',
    config: { ...base, harness: true },
    env: {},
    existsSync: (p) => existing.has(p) || p.startsWith(resourcesPath),
  })
  assert.deepEqual(packaged.orchestrator.args, [`${resourcesPath}/app/apps/calvin/src/server.mjs`])
  assert.equal(packaged.harness, false, 'harness mode is dev-only')
})

test('harness mode defaults inference to the Gemma 4 12B model unless overridden', async () => {
  const { HARNESS_DEFAULT_MODEL, harnessInferenceModel } = await import('../lib/config.mjs')
  assert.equal(HARNESS_DEFAULT_MODEL, 'mlx-community/gemma-4-12B-it-OptiQ-4bit')
  assert.equal(harnessInferenceModel({ model: DEFAULT_INFERENCE.model, env: {} }), HARNESS_DEFAULT_MODEL)
  assert.equal(harnessInferenceModel({ model: null, env: {} }), HARNESS_DEFAULT_MODEL)
  assert.equal(harnessInferenceModel({ model: 'mlx-community/Qwen2.5-7B-Instruct-4bit', env: {} }), 'mlx-community/Qwen2.5-7B-Instruct-4bit')
  assert.equal(harnessInferenceModel({ model: DEFAULT_INFERENCE.model, env: { INFERENCE_MODEL: 'custom/model' } }), 'custom/model')
})

test('migrateLegacyConfig copies an old config.json once and leaves the original in place', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { migrateLegacyConfig, LEGACY_USER_DATA_DIR, configFile, ensureConfigFile } = await import('../lib/config.mjs')
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-migrate-test-'))
  const newDir = path.join(appDataDir, 'calvin-desktop')
  const legacyDir = path.join(appDataDir, LEGACY_USER_DATA_DIR)
  fs.mkdirSync(legacyDir, { recursive: true })
  const legacyFile = path.join(legacyDir, 'config.json')
  fs.writeFileSync(legacyFile, JSON.stringify({ account: { url: 'http://localhost:4123' } }))

  assert.equal(migrateLegacyConfig(newDir, { appDataDir }), true)
  assert.equal(fs.readFileSync(configFile(newDir), 'utf8'), fs.readFileSync(legacyFile, 'utf8'))
  assert.equal(fs.existsSync(legacyFile), true, 'the original config.json is kept')

  // Second call does nothing, and an existing new config is never overwritten.
  fs.writeFileSync(configFile(newDir), JSON.stringify({ account: { url: 'http://new' } }))
  assert.equal(migrateLegacyConfig(newDir, { appDataDir }), false)
  assert.equal(JSON.parse(fs.readFileSync(configFile(newDir), 'utf8')).account.url, 'http://new')

  // No legacy folder: nothing happens.
  const otherDir = path.join(appDataDir, 'other')
  assert.equal(migrateLegacyConfig(otherDir, { appDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-empty-')) }), false)
  assert.equal(fs.existsSync(configFile(otherDir)), false)
  ensureConfigFile(newDir)
})

test('SecretStore encrypts to the user-data folder and migratePlaintextSecrets moves keys out of config', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { SecretStore, migratePlaintextSecrets, secretRef, isSecretRef } = await import('../lib/secrets.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-secrets-test-'))
  // Fake keychain cipher: reversible XOR so the stored file is not the plaintext.
  const encrypt = (s) => Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ 0x5a))
  const decrypt = (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString('utf8')
  const store = new SecretStore({ dir: path.join(dir, 'secrets'), encrypt, decrypt, isAvailable: () => true })
  assert.equal(store.available(), true)
  const ref = store.set('codeplans.apiKey', 'cpk_secret_value')
  assert.equal(ref, secretRef('codeplans.apiKey'))
  assert.equal(isSecretRef(ref), true)
  assert.equal(store.get('codeplans.apiKey'), 'cpk_secret_value')
  const raw = fs.readFileSync(store.file('codeplans.apiKey'))
  assert.equal(raw.toString('utf8').includes('cpk_secret_value'), false, 'stored ciphertext is not plaintext')
  assert.deepEqual(store.names(), ['codeplans.apiKey'])

  const config = { account: { url: 'http://localhost:4123', apiKey: 'cpk_plain' }, inference: { enabled: true, apiKey: 'sk-plain' } }
  const res = migratePlaintextSecrets(config, store)
  assert.deepEqual(res.moved.sort(), ['codeplans.apiKey', 'inference.apiKey'])
  assert.equal(res.config.account.apiKey, undefined)
  assert.equal(res.config.account.apiKeyRef, 'secret:codeplans.apiKey')
  assert.equal(res.config.inference.apiKey, undefined)
  assert.equal(res.config.inference.apiKeyRef, 'secret:inference.apiKey')
  assert.equal(store.get('inference.apiKey'), 'sk-plain')

  // Unavailable keychain: plaintext is left untouched rather than lost.
  const locked = new SecretStore({ dir: path.join(dir, 'secrets-locked'), encrypt, decrypt, isAvailable: () => false })
  const kept = migratePlaintextSecrets({ account: { apiKey: 'cpk_stays' } }, locked)
  assert.equal(kept.config.account.apiKey, 'cpk_stays')
  assert.deepEqual(kept.moved, [])
})

test('buildSidecarSpecs passes keychain secrets and the database path to the orchestrator', async () => {
  const { buildSidecarSpecs } = await import('../lib/config.mjs')
  const base = { nodePort: 4177, voicePort: 4180, account: { url: 'http://localhost:4123', mcpUrl: 'http://localhost:4123/api/mcp/voice/mcp', name: 'Alex', email: 'a@b.c' }, inference: { enabled: false, provider: 'bundled-mlx' } }
  const specs = buildSidecarSpecs({
    appRoot: '/repo/apps/desktop',
    execPath: '/e',
    config: base,
    configFile: '/user/config.json',
    env: {},
    existsSync: () => false,
    secrets: { codeplansApiKey: 'cpk_from_keychain', inferenceApiKey: '' },
    dbPath: '/user/calvin.db',
  })
  assert.equal(specs.orchestrator.env.CODEPLANS_API_KEY, 'cpk_from_keychain')
  assert.equal(specs.orchestrator.env.CALVIN_DB_PATH, '/user/calvin.db')
  assert.equal(specs.orchestrator.env.CALVIN_SETTINGS_FILE, '/user/config.json')
})

test('secrets server stores and reads secrets over loopback with a bearer token', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { SecretStore } = await import('../lib/secrets.mjs')
  const { createSecretsServer } = await import('../lib/secrets-server.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-secrets-server-'))
  const encrypt = (s) => Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ 0x33))
  const decrypt = (b) => Buffer.from(b.map((x) => x ^ 0x33)).toString('utf8')
  const store = new SecretStore({ dir, encrypt, decrypt, isAvailable: () => true })
  const srv = createSecretsServer({ store, token: 'tok-123' })
  const url = await srv.start()
  try {
    const unauthorized = await fetch(`${url}/secrets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'inference.apiKey', value: 'sk-secret' }) })
    assert.equal(unauthorized.status, 401)
    const put = await fetch(`${url}/secrets`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-123' }, body: JSON.stringify({ name: 'inference.apiKey', value: 'sk-secret' }) })
    assert.equal(put.status, 200)
    const putBody = await put.json()
    assert.equal(putBody.ref, 'secret:inference.apiKey')
    assert.equal(store.get('inference.apiKey'), 'sk-secret')
    const got = await fetch(`${url}/secrets/inference.apiKey`, { headers: { Authorization: 'Bearer tok-123' } })
    assert.equal((await got.json()).value, 'sk-secret')
    const missing = await fetch(`${url}/secrets/nope`, { headers: { Authorization: 'Bearer tok-123' } })
    assert.equal(missing.status, 404)
    // Stored ciphertext is not plaintext.
    assert.equal(fs.readFileSync(store.file('inference.apiKey')).toString('utf8').includes('sk-secret'), false)
  } finally {
    srv.stop()
  }
})
