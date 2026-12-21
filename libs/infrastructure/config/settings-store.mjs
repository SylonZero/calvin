/**
 * Settings store — account, inference and voice configuration for Calvin.
 *
 * Persists to a JSON file (mode 0600): in the desktop app that is the same
 * config.json the Electron shell owns; in dev it is CALVIN_SETTINGS_FILE (or
 * in-memory when unset). Environment variables are a fallback for dev and the
 * MVP harness; stored values win over env so saving in the UI takes effect
 * immediately without a restart.
 *
 * Never logs or returns the raw API key: the HTTP layer only sees redacted()
 * or explicit getters used to build a session / test a connection.
 */

import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_VOICE as DEFAULT_KOKORO_VOICE, SPEED_MAX, SPEED_MIN, VALID_VOICE_IDS } from './voice-options.mjs'
import { CLOUD_PROVIDERS, CLOUD_DEFAULT_MODELS } from '../inference/cloud.mjs'
import { DEFAULT_REGISTRY, normalizeRegistry, registryOptions } from './spec-registry.mjs'

export { CLOUD_PROVIDERS, CLOUD_DEFAULT_MODELS }

export const DEFAULT_ACCOUNT = { url: '', mcpUrl: '', apiKey: '', apiKeyRef: null, writeApiKey: '', writeApiKeyRef: null, name: '', email: '' }
export const DEFAULT_INFERENCE = {
  enabled: false,
  provider: 'bundled-mlx',
  preset: null,
  model: 'mlx-community/Qwen2.5-3B-Instruct-4bit',
  baseUrl: null,
  apiKey: null,
  apiKeyRef: null,
  timeoutMs: 20000,
  tier: null, // null = default tier for the provider/model (routed or model-led)
}
export const DEFAULT_VOICE = { voice: DEFAULT_KOKORO_VOICE, speed: 1.0, language: 'en' }
// Proactive foreman: on by default (it only ever offers, never acts), with a
// single switch to turn every watcher off and a local time for morning triage.
export const DEFAULT_FOREMAN = { enabled: true, morningTriageAt: '08:30' }
export const DEFAULT_MCP_URL = 'http://localhost:4123/api/mcp/voice/mcp'
export const VOICE_MCP_PATH = '/api/mcp/voice/mcp'
const LEGACY_MCP_URL = 'http://localhost:4123/api/mcp/mcp'

const truthy = (v) => ['1', 'true', 'yes', 'on'].includes(String(v || '').trim().toLowerCase())

export function normalizeAccount(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {}
  return {
    url: String(r.url || '').trim(),
    mcpUrl: String(r.mcpUrl || '').trim(),
    apiKey: String(r.apiKey || '').trim(),
    apiKeyRef: typeof r.apiKeyRef === 'string' && r.apiKeyRef.trim() ? r.apiKeyRef.trim() : null,
    // Author-scoped key for writes on /api/mcp/mcp (never used for review decisions).
    writeApiKey: String(r.writeApiKey || '').trim(),
    writeApiKeyRef: typeof r.writeApiKeyRef === 'string' && r.writeApiKeyRef.trim() ? r.writeApiKeyRef.trim() : null,
    name: String(r.name || '').trim(),
    email: String(r.email || '').trim(),
  }
}

/** Cloud providers always run model-led: there is no routed override for Claude/OpenAI/Fireworks/Nexus. */
export const LOCAL_DEFAULT_MODEL = DEFAULT_INFERENCE.model
const VALID_PROVIDERS = ['openai-compatible', ...CLOUD_PROVIDERS]

export function defaultModelForProvider(provider, model) {
  const m = typeof model === 'string' ? model.trim() : ''
  if (CLOUD_PROVIDERS.has(provider)) {
    // Never send the bundled local model id to a cloud provider.
    if (!m || m === LOCAL_DEFAULT_MODEL) return CLOUD_DEFAULT_MODELS[provider]
    return m
  }
  return m || LOCAL_DEFAULT_MODEL
}

export function normalizeInference(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const provider = VALID_PROVIDERS.includes(r.provider) ? r.provider : 'bundled-mlx'
  const presetRaw = typeof r.preset === 'string' ? r.preset.trim().toLowerCase() : ''
  const preset = provider === 'openai-compatible' && ['ollama', 'lmstudio', 'llamacpp', 'custom'].includes(presetRaw) ? presetRaw : null
  const timeoutMs = Number(r.timeoutMs)
  const cloud = CLOUD_PROVIDERS.has(provider)
  return {
    enabled: r.enabled === true,
    provider,
    preset,
    model: defaultModelForProvider(provider, r.model),
    baseUrl: typeof r.baseUrl === 'string' && r.baseUrl.trim() ? r.baseUrl.trim().replace(/\/$/, '') : null,
    apiKey: typeof r.apiKey === 'string' && r.apiKey.trim() ? r.apiKey.trim() : null,
    apiKeyRef: typeof r.apiKeyRef === 'string' && r.apiKeyRef.trim() ? r.apiKeyRef.trim() : null,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_INFERENCE.timeoutMs,
    // Cloud providers are always model-led; local providers default to routed and may be overridden.
    tier: cloud ? 'model-led' : r.tier === 'routed' || r.tier === 'model-led' ? r.tier : null,
  }
}

export function normalizeVoice(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const speed = Number(r.speed)
  const requested = String(r.voice || '').trim()
  return {
    voice: VALID_VOICE_IDS.has(requested) ? requested : DEFAULT_VOICE.voice,
    speed: Number.isFinite(speed) ? Math.min(SPEED_MAX, Math.max(SPEED_MIN, speed)) : DEFAULT_VOICE.speed,
    language: 'en',
  }
}

export function normalizeForeman(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const at = typeof r.morningTriageAt === 'string' ? r.morningTriageAt.trim() : ''
  const valid = /^([01]\d|2[0-3]):[0-5]\d$/.test(at)
  return {
    enabled: r.enabled !== false,
    morningTriageAt: valid ? at : DEFAULT_FOREMAN.morningTriageAt,
  }
}

export function redactKey(key) {
  return key ? 'cpk_…' : ''
}

export class SettingsStore {
  constructor({ filePath = null, env = process.env } = {}) {
    this.filePath = filePath
    this.env = env
    this.memory = null
  }

  #readFile() {
    if (!this.filePath) return this.memory || {}
    try {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
    } catch {
      return {}
    }
  }

  #writeFile(mergePatch) {
    const current = this.#readFile()
    const next = { ...current, ...mergePatch }
    if (!this.filePath) {
      this.memory = next
      return
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    fs.writeFileSync(this.filePath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    try {
      fs.chmodSync(this.filePath, 0o600)
    } catch {
      /* best effort */
    }
  }

  /** Effective settings: stored values win, env is the fallback. */
  read() {
    const file = this.#readFile()
    const env = this.env || {}
    const storedAccount = normalizeAccount(file.account || {})
    const envAccount = normalizeAccount({
      url: env.CODEPLANS_URL || '',
      mcpUrl: env.CODEPLANS_MCP_URL || '',
      apiKey: env.CODEPLANS_API_KEY || '',
      writeApiKey: env.CODEPLANS_WRITE_API_KEY || '',
      name: env.CODEPLANS_USER_NAME || '',
      email: env.CODEPLANS_USER_EMAIL || '',
    })
    // A stored key wins over the environment. When the stored account keeps
    // only a keychain reference (apiKey: '', apiKeyRef: 'secret:…'), the env
    // key — read once when the app started — must not shadow it: resolvedAccount()
    // fetches the current key from the keychain for the reference. (Otherwise a
    // key saved in Settings/the wizard was ignored until the app restarted and
    // the session used the stale launch-time key → HTTP 401.)
    const storedHasKey = Boolean(storedAccount.apiKey || storedAccount.apiKeyRef)
    const storedHasWriteKey = Boolean(storedAccount.writeApiKey || storedAccount.writeApiKeyRef)
    const account = {
      url: storedAccount.url || envAccount.url,
      mcpUrl: storedAccount.mcpUrl || envAccount.mcpUrl || (storedAccount.url || envAccount.url ? '' : DEFAULT_MCP_URL),
      apiKey: storedHasKey ? storedAccount.apiKey : envAccount.apiKey,
      apiKeyRef: storedAccount.apiKeyRef,
      writeApiKey: storedHasWriteKey ? storedAccount.writeApiKey : envAccount.writeApiKey,
      writeApiKeyRef: storedAccount.writeApiKeyRef,
      name: storedAccount.name || envAccount.name,
      email: storedAccount.email || envAccount.email,
    }
    // Calvin talks to the voice toolset endpoint. Upgrade the legacy default
    // and base-URL-derived paths to it.
    if (account.mcpUrl === LEGACY_MCP_URL) account.mcpUrl = DEFAULT_MCP_URL
    if (!account.mcpUrl && account.url) account.mcpUrl = `${account.url.replace(/\/$/, '')}${VOICE_MCP_PATH}`
    if (account.mcpUrl && account.mcpUrl.endsWith('/api/mcp/mcp')) account.mcpUrl = account.mcpUrl.replace(/\/api\/mcp\/mcp$/, VOICE_MCP_PATH)

    const storedInference = normalizeInference(file.inference || {})
    // Pick the env key that belongs to the configured provider (never hand the
    // Anthropic key to Fireworks or vice versa); INFERENCE_API_KEY is the generic fallback.
    const envProvider = VALID_PROVIDERS.includes(env.INFERENCE_PROVIDER) ? env.INFERENCE_PROVIDER : 'bundled-mlx'
    const envApiKey =
      envProvider === 'anthropic'
        ? env.ANTHROPIC_API_KEY || env.INFERENCE_API_KEY
        : envProvider === 'openai'
          ? env.OPENAI_API_KEY || env.INFERENCE_API_KEY
          : envProvider === 'fireworks' || envProvider === 'nexus'
            ? env.FIREWORKS_API_KEY || env.INFERENCE_API_KEY
            : env.INFERENCE_API_KEY || env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY || env.FIREWORKS_API_KEY
    const envInference = normalizeInference({
      enabled: truthy(env.INFERENCE_ENABLED) || truthy(env.LOCAL_INFERENCE),
      provider: env.INFERENCE_PROVIDER,
      preset: env.INFERENCE_PRESET,
      model: env.INFERENCE_MODEL || undefined,
      baseUrl: env.INFERENCE_BASE_URL || null,
      apiKey: envApiKey || undefined,
      timeoutMs: env.INFERENCE_TIMEOUT_MS ? Number(env.INFERENCE_TIMEOUT_MS) : undefined,
      tier: env.CALVIN_TIER || undefined,
    })
    // Stored inference wins (the settings file is the source of truth); an
    // explicit session override (desktop --inference) or a missing block uses env.
    const override = truthy(env.CALVIN_INFERENCE_OVERRIDE)
    const inference = file.inference && !override
      ? storedInference
      : { ...envInference, model: envInference.model || DEFAULT_INFERENCE.model }

    const storedVoice = normalizeVoice(file.voice || {})
    const envVoice = normalizeVoice({
      voice: env.KOKORO_VOICE || undefined,
      speed: env.KOKORO_SPEED ? Number(env.KOKORO_SPEED) : undefined,
      language: env.VOICE_LANGUAGE || 'en',
    })
    const voice = file.voice ? storedVoice : envVoice

    const foreman = normalizeForeman(file.foreman || {})

    // Which spec registry Calvin uses. CodePlans is the only one that works
    // today; it is the default when CODEPLANS_* env vars are present (or not).
    const envRegistry = env.CODEPLANS_API_KEY || env.CODEPLANS_URL || env.CODEPLANS_MCP_URL ? 'codeplans' : DEFAULT_REGISTRY
    const registry = normalizeRegistry(file.registry || envRegistry)

    // The name the user typed in the setup wizard (local only). Used to greet
    // them ("Good evening, Alex.") instead of the registry identity's name.
    const userName = String(file.userName || '').trim().slice(0, 80)

    return { account, inference, voice, foreman, registry, userName }
  }

  get userName() {
    return this.read().userName
  }

  get account() {
    return this.read().account
  }

  get inference() {
    return this.read().inference
  }

  get voice() {
    return this.read().voice
  }

  get foreman() {
    return this.read().foreman
  }

  get registry() {
    return this.read().registry
  }

  /** True when an account has both an API key and an MCP URL. */
  accountConfigured() {
    const a = this.account
    return Boolean((a.apiKey || a.apiKeyRef) && a.mcpUrl)
  }

  /** Settings safe to return over HTTP: no raw keys. */
  redacted() {
    const { account, inference, voice, foreman, registry, userName } = this.read()
    return {
      userName,
      configured: Boolean((account.apiKey || account.apiKeyRef) && account.mcpUrl),
      needsSetup: !((account.apiKey || account.apiKeyRef) && account.mcpUrl),
      account: {
        url: account.url,
        mcpUrl: account.mcpUrl,
        name: account.name,
        email: account.email,
        hasApiKey: Boolean(account.apiKey || account.apiKeyRef),
        apiKey: redactKey(account.apiKey || account.apiKeyRef),
        hasWriteApiKey: Boolean(account.writeApiKey || account.writeApiKeyRef),
        writeApiKey: redactKey(account.writeApiKey || account.writeApiKeyRef),
      },
      inference: { ...inference, apiKey: inference.apiKey || inference.apiKeyRef ? '••••' : null },
      voice,
      foreman,
      registry,
      registries: registryOptions(),
    }
  }

  updateUserName(name) {
    const userName = String(name || '').trim().slice(0, 80)
    this.#writeFile({ userName })
    return userName
  }

  updateAccount(account) {
    const next = normalizeAccount(account)
    this.#writeFile({ account: next })
    return next
  }

  signOutAccount() {
    const current = this.#readFile()
    const next = { ...current }
    if (next.account) {
      next.account = { ...normalizeAccount(next.account), apiKey: '', apiKeyRef: null, writeApiKey: '', writeApiKeyRef: null }
    }
    if (!this.filePath) this.memory = next
    else this.#writeFile(next)
    return this.redacted()
  }

  updateInference(patch) {
    const current = this.#readFile()
    const merged = normalizeInference({ ...(current.inference || {}), ...patch })
    this.#writeFile({ inference: merged })
    return merged
  }

  updateVoice(patch) {
    const current = this.#readFile()
    const merged = normalizeVoice({ ...(current.voice || {}), ...patch })
    this.#writeFile({ voice: merged })
    return merged
  }

  updateForeman(patch) {
    const current = this.#readFile()
    const merged = normalizeForeman({ ...(current.foreman || {}), ...patch })
    this.#writeFile({ foreman: merged })
    return merged
  }
}
