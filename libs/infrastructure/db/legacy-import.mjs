/**
 * One-time import of the pre-Calvin desktop config.json into the settings
 * table. The original file is kept untouched, the import is logged, and API
 * keys are never copied: the user re-enters keys (they go to the keychain).
 */
import fs from 'node:fs'
import path from 'node:path'
import { getSetting, setSetting } from './repositories.mjs'

export const LEGACY_IMPORT_KEY = 'legacy_config_import'

const NON_SECRET_ACCOUNT = ['url', 'mcpUrl', 'name', 'email']
const NON_SECRET_INFERENCE = ['enabled', 'provider', 'preset', 'model', 'baseUrl', 'timeoutMs']

/**
 * Import `legacyFile` once. Returns { imported, reason?, fields?, skippedSecrets?, sourcePath?, backupPath? }.
 */
export function importLegacyConfig({ legacyFile, db, now = new Date().toISOString() }) {
  if (!legacyFile || !fs.existsSync(legacyFile)) return { imported: false, reason: 'no legacy config.json' }
  const prior = getSetting(db, LEGACY_IMPORT_KEY)
  if (prior && prior.imported) return { imported: false, reason: 'already imported', prior }

  let raw
  try {
    raw = JSON.parse(fs.readFileSync(legacyFile, 'utf8'))
  } catch (err) {
    return { imported: false, reason: `unreadable config.json: ${err?.message || err}` }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { imported: false, reason: 'config.json is not an object' }

  const fields = []
  const skippedSecrets = []
  const existingSettings = getSetting(db, 'settings') || {}
  const nextSettings = { ...existingSettings }

  if (raw.account && typeof raw.account === 'object') {
    const account = {}
    for (const k of NON_SECRET_ACCOUNT) {
      if (raw.account[k] !== undefined) {
        account[k] = raw.account[k]
        fields.push(`account.${k}`)
      }
    }
    if (raw.account.apiKey) skippedSecrets.push('account.apiKey')
    if (Object.keys(account).length) nextSettings.account = { ...(nextSettings.account || {}), ...account }
  }
  if (raw.inference && typeof raw.inference === 'object') {
    const inference = {}
    for (const k of NON_SECRET_INFERENCE) {
      if (raw.inference[k] !== undefined) {
        inference[k] = raw.inference[k]
        fields.push(`inference.${k}`)
      }
    }
    if (raw.inference.apiKey) skippedSecrets.push('inference.apiKey')
    if (Object.keys(inference).length) nextSettings.inference = { ...(nextSettings.inference || {}), ...inference }
  }
  if (raw.voice && typeof raw.voice === 'object') {
    const voice = {}
    for (const k of ['voice', 'speed', 'language']) {
      if (raw.voice[k] !== undefined) {
        voice[k] = raw.voice[k]
        fields.push(`voice.${k}`)
      }
    }
    if (Object.keys(voice).length) nextSettings.voice = { ...(nextSettings.voice || {}), ...voice }
  }
  if (raw.harness !== undefined) {
    nextSettings.harness = Boolean(raw.harness)
    fields.push('harness')
  }

  if (Object.keys(nextSettings).length) setSetting(db, 'settings', nextSettings)

  // Keep a backup copy next to the original; the original itself is never modified.
  const backupPath = `${legacyFile}.pre-db`
  try {
    if (!fs.existsSync(backupPath)) fs.copyFileSync(legacyFile, backupPath)
  } catch {
    /* best effort */
  }

  const record = {
    imported: true,
    sourcePath: legacyFile,
    backupPath,
    importedAt: now,
    fields,
    skippedSecrets,
  }
  setSetting(db, LEGACY_IMPORT_KEY, record)
  return record
}

/** Resolve the legacy config path for a user-data dir (kept as a helper for callers). */
export function legacyConfigPath(dir) {
  return path.join(dir, 'config.json')
}
