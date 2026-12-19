/**
 * OS keychain-backed secret store for the desktop shell.
 *
 * Secrets (API keys, tokens) are encrypted with Electron's safeStorage
 * (Keychain-backed on macOS) and written as ciphertext files under the app's
 * user-data folder. The database and config.json only ever hold a reference
 * ("secret:<name>"), never the value. The encrypt/decrypt pair is injected so
 * the store is unit-testable without Electron.
 */
import fs from 'node:fs'
import path from 'node:path'

export function secretRef(name) {
  return `secret:${name}`
}

export function isSecretRef(value) {
  return typeof value === 'string' && value.startsWith('secret:')
}

function safeName(name) {
  return String(name).replace(/[^a-zA-Z0-9._-]/g, '_')
}

export class SecretStore {
  constructor({ dir, encrypt, decrypt, isAvailable = () => true }) {
    this.dir = dir
    this.encrypt = encrypt
    this.decrypt = decrypt
    this.isAvailable = isAvailable
  }

  file(name) {
    return path.join(this.dir, `${safeName(name)}.bin`)
  }

  available() {
    try {
      return Boolean(this.isAvailable())
    } catch {
      return false
    }
  }

  has(name) {
    return fs.existsSync(this.file(name))
  }

  names() {
    if (!fs.existsSync(this.dir)) return []
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith('.bin'))
      .map((f) => f.slice(0, -4))
  }

  /** Store a secret encrypted; returns its reference. Throws if encryption is unavailable. */
  set(name, value) {
    if (!this.available()) throw new Error('OS keychain encryption is not available')
    const buf = this.encrypt(String(value))
    if (!Buffer.isBuffer(buf)) throw new Error('encrypt must return a Buffer')
    fs.mkdirSync(this.dir, { recursive: true })
    fs.writeFileSync(this.file(name), buf, { mode: 0o600 })
    try {
      fs.chmodSync(this.file(name), 0o600)
    } catch {
      /* best effort */
    }
    return secretRef(name)
  }

  /** Read and decrypt a secret, or null when missing/unreadable. */
  get(name) {
    try {
      const buf = fs.readFileSync(this.file(name))
      return this.decrypt(buf)
    } catch {
      return null
    }
  }

  delete(name) {
    try {
      fs.unlinkSync(this.file(name))
      return true
    } catch {
      return false
    }
  }
}

/**
 * Move plaintext keys out of a loaded config object into the keychain.
 * Returns { config, moved: [names], refs: { name: 'secret:name' } } — the
 * returned config has no plaintext key fields.
 */
export function migratePlaintextSecrets(config, store) {
  const next = JSON.parse(JSON.stringify(config || {}))
  const moved = []
  const refs = {}
  const move = (name, holder, field) => {
    if (!holder || typeof holder[field] !== 'string' || !holder[field].trim()) return
    if (!isSecretRef(holder[field])) {
      if (store.available()) {
        store.set(name, holder[field])
        moved.push(name)
      } else {
        return // leave it untouched when the keychain is unavailable
      }
    }
    delete holder[field]
    holder[`${field}Ref`] = secretRef(name)
    refs[name] = secretRef(name)
  }
  move('codeplans.apiKey', next.account, 'apiKey')
  move('inference.apiKey', next.inference, 'apiKey')
  return { config: next, moved, refs }
}
