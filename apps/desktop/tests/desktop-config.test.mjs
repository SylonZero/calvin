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
  assert.deepEqual(specs.orchestrator.args, ['/repo/apps/jarvis/src/server.mjs'])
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
    config: { ...base, inference: { enabled: true, model: 'mlx-community/Qwen2.5-3B-Instruct-4bit' } },
    env: {},
    existsSync: (p) => existing.has(p),
  })
  assert.equal(on.orchestrator.env.INFERENCE_ENABLED, '1')
  assert.equal(on.orchestrator.env.INFERENCE_URL, 'http://127.0.0.1:4180')
  assert.equal(on.orchestrator.env.INFERENCE_MODEL, 'mlx-community/Qwen2.5-3B-Instruct-4bit')
  assert.equal(on.voice.env.LOCAL_INFERENCE, '1')
  assert.equal(on.voice.env.INFERENCE_MODEL, 'mlx-community/Qwen2.5-3B-Instruct-4bit')
})

test('buildSidecarSpecs resolves packaged resources', () => {
  const resourcesPath = '/Applications/App.app/Contents/Resources'
  const existing = new Set([
    `${resourcesPath}/app/apps/jarvis/src/server.mjs`,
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
  assert.deepEqual(specs.orchestrator.args, [`${resourcesPath}/app/apps/jarvis/src/server.mjs`])
  assert.equal(specs.voice.command, `${resourcesPath}/voice/bin/codeplans-voice`)
  assert.deepEqual(specs.voice.args, [])
})
