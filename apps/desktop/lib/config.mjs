/**
 * Desktop configuration and sidecar specification.
 *
 * Kept free of Electron imports so it can be unit-tested with plain Node.
 */

import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_INFERENCE = {
  enabled: false,
  provider: 'bundled-mlx',
  preset: null,
  model: 'mlx-community/Qwen2.5-3B-Instruct-4bit',
  baseUrl: null,
  apiKey: null,
  timeoutMs: 20000,
}

export const DEFAULT_ACCOUNT = { url: '', mcpUrl: '', apiKey: '', name: '', email: '' }
export const DEFAULT_VOICE = { voice: 'af_heart', speed: 1.0, language: 'en' }

/** Test-harness mode defaults to the Gemma 4 12B bundled model for conversational testing. */
export const HARNESS_DEFAULT_MODEL = 'mlx-community/gemma-4-12B-it-OptiQ-4bit'

/**
 * Model to use in test-harness mode: an explicit INFERENCE_MODEL env or a
 * non-default model in config.json wins; otherwise the Gemma 4 12B variant.
 */
export function harnessInferenceModel({ model = null, env = process.env } = {}) {
  const envModel = String(env.INFERENCE_MODEL || '').trim()
  if (envModel) return envModel
  if (model && model !== DEFAULT_INFERENCE.model) return model
  return HARNESS_DEFAULT_MODEL
}

export const DEFAULT_CONFIG = {
  mcpUrl: 'http://localhost:4123/api/mcp/voice/mcp',
  apiKey: '',
  nodePort: 4177,
  voicePort: 4180,
  voiceEnabled: true,
  harness: false,
  account: { ...DEFAULT_ACCOUNT },
  voice: { ...DEFAULT_VOICE },
  inference: { ...DEFAULT_INFERENCE },
}

/** userData folder name used before the Calvin rename (kept for the one-time config import). */
export const LEGACY_USER_DATA_DIR = 'codeplans-voice-assistant-desktop'

/**
 * Copy an existing config.json from the old app's userData folder into the new
 * one, once, if the new folder has no config yet. The original is left in
 * place. Returns true when a copy was made.
 */
export function migrateLegacyConfig(dir, { appDataDir } = {}) {
  if (!appDataDir) return false
  const target = path.join(dir, 'config.json')
  if (fs.existsSync(target)) return false
  const legacy = path.join(appDataDir, LEGACY_USER_DATA_DIR, 'config.json')
  if (!fs.existsSync(legacy)) return false
  fs.mkdirSync(dir, { recursive: true })
  fs.copyFileSync(legacy, target)
  try {
    fs.chmodSync(target, 0o600)
  } catch {
    /* best effort */
  }
  return true
}

export function configFile(dir) {
  return path.join(dir, 'config.json')
}

export function logsDir(dir) {
  return path.join(dir, 'logs')
}

/** Create the config file with defaults (mode 0600) if it does not exist yet. */
export function ensureConfigFile(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const file = configFile(dir)
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', { mode: 0o600 })
    try {
      fs.chmodSync(file, 0o600)
    } catch {
      /* best effort */
    }
  }
  return file
}

/** Write config.json (mode 0600). Used after secrets move to the keychain. */
export function writeConfig(dir, config) {
  fs.mkdirSync(dir, { recursive: true })
  const file = configFile(dir)
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    /* best effort */
  }
  return file
}

/** Read config.json (if present) merged over the defaults. */
export function loadConfig(dir) {
  let raw = {}
  try {
    raw = JSON.parse(fs.readFileSync(configFile(dir), 'utf8'))
  } catch (err) {
    if (err?.code !== 'ENOENT') console.warn(`[desktop] could not read config.json: ${err.message}`)
  }
  const cfg = { ...DEFAULT_CONFIG, ...raw }
  cfg.nodePort = Number(cfg.nodePort) || DEFAULT_CONFIG.nodePort
  cfg.voicePort = Number(cfg.voicePort) || DEFAULT_CONFIG.voicePort
  cfg.voiceEnabled = cfg.voiceEnabled !== false
  cfg.harness = cfg.harness === true
  cfg.mcpUrl = String(cfg.mcpUrl || DEFAULT_CONFIG.mcpUrl)
  cfg.apiKey = String(cfg.apiKey || '')
  if (cfg.userName) cfg.userName = String(cfg.userName)
  if (cfg.userEmail) cfg.userEmail = String(cfg.userEmail)
  if (cfg.keysFile) cfg.keysFile = String(cfg.keysFile)
  const acc = raw && typeof raw.account === 'object' && raw.account !== null ? raw.account : {}
  cfg.account = {
    ...DEFAULT_ACCOUNT,
    url: String(acc.url || ''),
    mcpUrl: String(acc.mcpUrl || ''),
    apiKey: String(acc.apiKey || ''),
    name: String(acc.name || ''),
    email: String(acc.email || ''),
  }
  // Legacy top-level apiKey/mcpUrl still work and seed the account block.
  if (!cfg.account.apiKey && cfg.apiKey) {
    cfg.account.apiKey = cfg.apiKey
    cfg.account.mcpUrl = cfg.account.mcpUrl || cfg.mcpUrl
    if (cfg.userName) cfg.account.name = cfg.account.name || cfg.userName
    if (cfg.userEmail) cfg.account.email = cfg.account.email || cfg.userEmail
  }
  if (cfg.account.url && !cfg.account.mcpUrl) cfg.account.mcpUrl = `${cfg.account.url.replace(/\/$/, '')}/api/mcp/voice/mcp`
  // Calvin talks to the voice toolset endpoint.
  if (cfg.mcpUrl === 'http://localhost:4123/api/mcp/mcp') cfg.mcpUrl = DEFAULT_CONFIG.mcpUrl
  if (cfg.account.mcpUrl && cfg.account.mcpUrl.endsWith('/api/mcp/mcp')) cfg.account.mcpUrl = cfg.account.mcpUrl.replace(/\/api\/mcp\/mcp$/, '/api/mcp/voice/mcp')
  if (cfg.mcpUrl && cfg.mcpUrl.endsWith('/api/mcp/mcp')) cfg.mcpUrl = cfg.mcpUrl.replace(/\/api\/mcp\/mcp$/, '/api/mcp/voice/mcp')
  const v = raw && typeof raw.voice === 'object' && raw.voice !== null ? raw.voice : {}
  const speed = Number(v.speed)
  cfg.voice = {
    voice: String(v.voice || DEFAULT_VOICE.voice),
    speed: Number.isFinite(speed) ? Math.min(1.25, Math.max(0.8, speed)) : DEFAULT_VOICE.speed,
    language: 'en',
  }
  const inf = raw && typeof raw.inference === 'object' && raw.inference !== null ? raw.inference : {}
  const provider = ['openai-compatible', 'anthropic', 'openai', 'fireworks', 'nexus'].includes(inf.provider) ? inf.provider : 'bundled-mlx'
  const presetRaw = typeof inf.preset === 'string' ? inf.preset.trim().toLowerCase() : ''
  const preset = provider === 'openai-compatible' && ['ollama', 'lmstudio', 'llamacpp', 'custom'].includes(presetRaw) ? presetRaw : null
  const timeoutMs = Number(inf.timeoutMs)
  cfg.inference = {
    ...DEFAULT_INFERENCE,
    ...inf,
    enabled: inf.enabled === true,
    provider,
    preset,
    model: String(inf.model || DEFAULT_INFERENCE.model),
    baseUrl: typeof inf.baseUrl === 'string' && inf.baseUrl.trim() ? inf.baseUrl.trim().replace(/\/$/, '') : null,
    apiKey: typeof inf.apiKey === 'string' && inf.apiKey.trim() ? inf.apiKey.trim() : null,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_INFERENCE.timeoutMs,
  }
  return cfg
}

/**
 * Build the commands and environments for the two sidecars.
 *
 * Dev mode resolves everything from the monorepo (appRoot = apps/desktop):
 *   orchestrator: process.execPath + ELECTRON_RUN_AS_NODE=1 → apps/calvin/src/server.mjs
 *   speech:       services/voice/.venv/bin/python → services/voice/server.py
 * Packaged mode resolves from extraResources:
 *   orchestrator: resourcesPath/app/apps/calvin/src/server.mjs (with libs under resourcesPath/app/libs)
 *   speech:       resourcesPath/voice/bin/codeplans-voice (or resourcesPath/voice/venv/bin/python → server.py)
 */
export function buildSidecarSpecs({
  appRoot,
  isPackaged = false,
  resourcesPath = '',
  execPath,
  config,
  configFile = null,
  env = process.env,
  existsSync = fs.existsSync,
  // Secrets resolved from the OS keychain (never written to config.json or the DB).
  secrets = {},
  dbPath = null,
  secretsUrl = null,
  secretsToken = null,
}) {
  const baseEnv = { ...env }
  delete baseEnv.ELECTRON_RUN_AS_NODE

  // Test-harness mode (calvin-harness: demo keys file + demo-user picker) is a
  // dev-only affordance; the packaged app always ships the calvin product app.
  const harness = !isPackaged && config.harness === true
  const devApp = harness ? 'calvin-harness' : 'calvin'
  const orchestratorScript = isPackaged
    ? path.join(resourcesPath, 'app', 'apps', 'calvin', 'src', 'server.mjs')
    : path.resolve(appRoot, '..', devApp, 'src', 'server.mjs')

  const account = config.account || DEFAULT_ACCOUNT
  const accountKey = secrets.codeplansApiKey || account.apiKey || config.apiKey || ''
  const accountMcpUrl = account.mcpUrl || config.mcpUrl
  const orchestratorEnv = {
    ...baseEnv,
    ELECTRON_RUN_AS_NODE: '1',
    PORT: String(config.nodePort),
    CODEPLANS_MCP_URL: accountMcpUrl,
    VOICE_WS_URL: `ws://127.0.0.1:${config.voicePort}`,
    VOICE_HTTP_URL: `http://127.0.0.1:${config.voicePort}`,
  }
  if (configFile) orchestratorEnv.CALVIN_SETTINGS_FILE = configFile
  if (dbPath) orchestratorEnv.CALVIN_DB_PATH = dbPath
  // Loopback keychain endpoint: the orchestrator stores/reads API keys via the
  // desktop shell's safeStorage (the sidecar cannot call Electron's safeStorage).
  if (secretsUrl) orchestratorEnv.CALVIN_SECRETS_URL = secretsUrl
  if (secretsToken) orchestratorEnv.CALVIN_SECRETS_TOKEN = secretsToken
  if (secrets.anthropicApiKey) orchestratorEnv.ANTHROPIC_API_KEY = secrets.anthropicApiKey
  if (accountKey) {
    orchestratorEnv.CODEPLANS_API_KEY = accountKey
    const name = account.name || config.userName
    const email = account.email || config.userEmail
    if (name) orchestratorEnv.CODEPLANS_USER_NAME = name
    if (email) orchestratorEnv.CODEPLANS_USER_EMAIL = email
  }
  // Demo keys are a dev-only convenience for calvin-harness; the packaged calvin app ships none.
  const keysFile = config.keysFile || path.resolve(appRoot, '..', '..', 'codeplans-local', 'local-api-keys.json')
  if (!isPackaged && existsSync(keysFile)) orchestratorEnv.CODEPLANS_KEYS_FILE = keysFile

  const inference = config.inference || {}
  const provider = ['openai-compatible', 'anthropic', 'openai', 'fireworks', 'nexus'].includes(inference.provider) ? inference.provider : 'bundled-mlx'
  if (inference.enabled) {
    // The orchestrator reads inference settings from the settings file; env is
    // the fallback and the override channel when the session forces inference on.
    if (inference.forced) {
      orchestratorEnv.INFERENCE_ENABLED = '1'
      orchestratorEnv.CALVIN_INFERENCE_OVERRIDE = '1'
    }
    orchestratorEnv.INFERENCE_PROVIDER = provider
    if (secrets.inferenceApiKey) orchestratorEnv.INFERENCE_API_KEY = secrets.inferenceApiKey
    if (inference.preset) orchestratorEnv.INFERENCE_PRESET = String(inference.preset)
    orchestratorEnv.INFERENCE_MODEL = String(inference.model || DEFAULT_INFERENCE.model)
    if (inference.baseUrl) orchestratorEnv.INFERENCE_BASE_URL = String(inference.baseUrl)
    orchestratorEnv.INFERENCE_TIMEOUT_MS = String(inference.timeoutMs || DEFAULT_INFERENCE.timeoutMs)
    if (provider === 'bundled-mlx') orchestratorEnv.INFERENCE_URL = `http://127.0.0.1:${config.voicePort}`
  }

  const orchestrator = {
    label: 'orchestrator',
    command: execPath,
    args: [orchestratorScript],
    cwd: path.dirname(orchestratorScript),
    env: orchestratorEnv,
  }

  const voiceSettings = config.voice || DEFAULT_VOICE
  const voiceEnv = {
    ...baseEnv,
    VOICE_PORT: String(config.voicePort),
    NODE_URL: `http://127.0.0.1:${config.nodePort}`,
    KOKORO_VOICE: String(voiceSettings.voice || DEFAULT_VOICE.voice),
    KOKORO_SPEED: String(voiceSettings.speed ?? DEFAULT_VOICE.speed),
    VOICE_LANGUAGE: String(voiceSettings.language || DEFAULT_VOICE.language),
    PYTHONUNBUFFERED: '1',
  }
  if (inference.enabled && provider === 'bundled-mlx') {
    voiceEnv.LOCAL_INFERENCE = '1'
    voiceEnv.INFERENCE_MODEL = String(inference.model || DEFAULT_INFERENCE.model)
  }
  const voiceScript = isPackaged
    ? path.join(resourcesPath, 'voice', 'server.py')
    : path.resolve(appRoot, '..', '..', 'services', 'voice', 'server.py')
  const pythonCandidates = isPackaged
    ? [path.join(resourcesPath, 'voice', 'bin', 'codeplans-voice'), path.join(resourcesPath, 'voice', 'venv', 'bin', 'python')]
    : [path.resolve(appRoot, '..', '..', 'services', 'voice', '.venv', 'bin', 'python')]
  const python = pythonCandidates.find((p) => existsSync(p))
  let voice = null
  if (config.voiceEnabled && python && (python.endsWith('codeplans-voice') || existsSync(voiceScript))) {
    voice = python.endsWith('codeplans-voice')
      ? { label: 'speech service', command: python, args: [], cwd: path.dirname(python), env: voiceEnv }
      : { label: 'speech service', command: python, args: [voiceScript], cwd: path.dirname(voiceScript), env: voiceEnv }
  }

  return {
    orchestrator,
    voice,
    harness,
    urls: {
      orchestrator: `http://127.0.0.1:${config.nodePort}`,
      voiceHealth: `http://127.0.0.1:${config.voicePort}/health`,
      voiceWs: `ws://127.0.0.1:${config.voicePort}`,
    },
  }
}
