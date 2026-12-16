/**
 * Desktop configuration and sidecar specification.
 *
 * Kept free of Electron imports so it can be unit-tested with plain Node.
 */

import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_INFERENCE = {
  enabled: false,
  model: 'mlx-community/Qwen2.5-3B-Instruct-4bit',
}

export const DEFAULT_CONFIG = {
  mcpUrl: 'http://localhost:4123/api/mcp/mcp',
  apiKey: '',
  nodePort: 4177,
  voicePort: 4180,
  voiceEnabled: true,
  inference: { ...DEFAULT_INFERENCE },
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
  cfg.mcpUrl = String(cfg.mcpUrl || DEFAULT_CONFIG.mcpUrl)
  cfg.apiKey = String(cfg.apiKey || '')
  if (cfg.userName) cfg.userName = String(cfg.userName)
  if (cfg.userEmail) cfg.userEmail = String(cfg.userEmail)
  if (cfg.keysFile) cfg.keysFile = String(cfg.keysFile)
  const inf = raw && typeof raw.inference === 'object' && raw.inference !== null ? raw.inference : {}
  cfg.inference = {
    ...DEFAULT_INFERENCE,
    ...inf,
    enabled: inf.enabled === true,
    model: String(inf.model || DEFAULT_INFERENCE.model),
  }
  return cfg
}

/**
 * Build the commands and environments for the two sidecars.
 *
 * Dev mode resolves everything from the monorepo (appRoot = apps/desktop):
 *   orchestrator: process.execPath + ELECTRON_RUN_AS_NODE=1 → apps/jarvis/src/server.mjs
 *   speech:       services/voice/.venv/bin/python → services/voice/server.py
 * Packaged mode resolves from extraResources:
 *   orchestrator: resourcesPath/app/apps/jarvis/src/server.mjs (with libs under resourcesPath/app/libs)
 *   speech:       resourcesPath/voice/bin/codeplans-voice (or resourcesPath/voice/venv/bin/python → server.py)
 */
export function buildSidecarSpecs({
  appRoot,
  isPackaged = false,
  resourcesPath = '',
  execPath,
  config,
  env = process.env,
  existsSync = fs.existsSync,
}) {
  const baseEnv = { ...env }
  delete baseEnv.ELECTRON_RUN_AS_NODE

  const orchestratorScript = isPackaged
    ? path.join(resourcesPath, 'app', 'apps', 'jarvis', 'src', 'server.mjs')
    : path.resolve(appRoot, '..', 'jarvis', 'src', 'server.mjs')

  const orchestratorEnv = {
    ...baseEnv,
    ELECTRON_RUN_AS_NODE: '1',
    PORT: String(config.nodePort),
    CODEPLANS_MCP_URL: config.mcpUrl,
    VOICE_WS_URL: `ws://127.0.0.1:${config.voicePort}`,
  }
  if (config.apiKey) {
    orchestratorEnv.CODEPLANS_API_KEY = config.apiKey
    if (config.userName) orchestratorEnv.CODEPLANS_USER_NAME = config.userName
    if (config.userEmail) orchestratorEnv.CODEPLANS_USER_EMAIL = config.userEmail
  }
  const keysFile = config.keysFile || path.resolve(appRoot, '..', '..', 'codeplans-local', 'local-api-keys.json')
  if (existsSync(keysFile)) orchestratorEnv.CODEPLANS_KEYS_FILE = keysFile

  const inference = config.inference || {}
  if (inference.enabled) {
    orchestratorEnv.INFERENCE_ENABLED = '1'
    orchestratorEnv.INFERENCE_URL = `http://127.0.0.1:${config.voicePort}`
    orchestratorEnv.INFERENCE_MODEL = String(inference.model || DEFAULT_INFERENCE.model)
  }

  const orchestrator = {
    label: 'orchestrator',
    command: execPath,
    args: [orchestratorScript],
    cwd: path.dirname(orchestratorScript),
    env: orchestratorEnv,
  }

  const voiceEnv = {
    ...baseEnv,
    VOICE_PORT: String(config.voicePort),
    NODE_URL: `http://127.0.0.1:${config.nodePort}`,
    PYTHONUNBUFFERED: '1',
  }
  if (inference.enabled) {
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
    urls: {
      orchestrator: `http://127.0.0.1:${config.nodePort}`,
      voiceHealth: `http://127.0.0.1:${config.voicePort}/health`,
      voiceWs: `ws://127.0.0.1:${config.voicePort}`,
    },
  }
}
