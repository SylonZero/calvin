/**
 * Local CodePlans Runtime: sets up and supervises a local CodePlans instance
 * for a beginner with no terminal.
 *
 * Distribution: download the pinned CodePlans release tarball on first use,
 * cache it in the app's user-data folder, verify its SHA-256 hash before
 * running it (and re-verify on reuse). Lifecycle: install -> start on a free
 * loopback port -> health-gate -> create the local account, mint an API key
 * (handed to the keychain by the caller) and create the first product.
 * Restart reuses the data dir and key; upgrade runs the new version's
 * migrations; uninstall removes binaries and keeps data unless asked.
 *
 * The filesystem/network/process pieces are injected so the runtime is fully
 * unit-testable without a real CodePlans release.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** The pinned CodePlans release. URL and SHA-256 are filled when the tarball is published. */
export const CODE_PLANS_RELEASE = Object.freeze({
  version: '0.7.16',
  url: null, // e.g. https://github.com/SylonZero/CodePlans/releases/download/v0.7.16/codeplans-0.7.16.tar.gz
  sha256: null, // hex digest of the tarball, verified before every run
})

export function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

export function verifySha256(buffer, expected) {
  if (!expected) throw new Error('No SHA-256 digest is pinned for the CodePlans release')
  const got = sha256Hex(buffer)
  if (got !== String(expected).toLowerCase()) {
    throw new Error(`CodePlans tarball hash mismatch (expected ${expected}, got ${got}) — refusing to run it`)
  }
  return true
}

export class LocalCodePlansRuntime {
  constructor({
    userDataDir,
    release = CODE_PLANS_RELEASE,
    fetchImpl = fetch,
    spawnImpl = null,
    extractImpl = null,
    healthCheck = null,
    bootstrap = null,
    log = () => {},
  } = {}) {
    if (!userDataDir) throw new Error('LocalCodePlansRuntime needs a userDataDir')
    this.userDataDir = userDataDir
    this.release = release
    this.fetchImpl = fetchImpl
    this.spawnImpl = spawnImpl
    this.extractImpl = extractImpl
    this.healthCheck = healthCheck
    this.bootstrap = bootstrap
    this.log = log
    this.process = null
    this.port = null
    this.baseUrl = null
  }

  get versionDir() {
    return path.join(this.userDataDir, 'local-codeplans', this.release.version)
  }

  get tarballPath() {
    return path.join(this.versionDir, `codeplans-${this.release.version}.tar.gz`)
  }

  get appDir() {
    return path.join(this.versionDir, 'app')
  }

  get dataDir() {
    return path.join(this.userDataDir, 'local-codeplans', 'data')
  }

  isInstalled() {
    return fs.existsSync(this.appDir)
  }

  /** Download the pinned tarball once, cache it, verify its hash; reuse re-verifies. */
  async ensureTarball() {
    if (!this.release.url) throw new Error(`No download URL is pinned for CodePlans ${this.release.version} yet`)
    if (fs.existsSync(this.tarballPath)) {
      const cached = fs.readFileSync(this.tarballPath)
      verifySha256(cached, this.release.sha256)
      this.log(`using cached CodePlans ${this.release.version} tarball (hash verified)`)
      return { path: this.tarballPath, cached: true }
    }
    const res = await this.fetchImpl(this.release.url)
    if (!res.ok) throw new Error(`Could not download CodePlans ${this.release.version}: HTTP ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    verifySha256(buf, this.release.sha256)
    fs.mkdirSync(this.versionDir, { recursive: true })
    fs.writeFileSync(this.tarballPath, buf)
    this.log(`downloaded CodePlans ${this.release.version} (hash verified)`)
    return { path: this.tarballPath, cached: false }
  }

  /** Install (download + verify + extract) the pinned release. Idempotent. */
  async install() {
    const { path: tarball } = await this.ensureTarball()
    if (!this.isInstalled()) {
      fs.mkdirSync(this.appDir, { recursive: true })
      if (this.extractImpl) await this.extractImpl(tarball, this.appDir)
      this.log(`installed CodePlans ${this.release.version} into ${this.appDir}`)
    }
    fs.mkdirSync(this.dataDir, { recursive: true })
    return { appDir: this.appDir, dataDir: this.dataDir, version: this.release.version }
  }

  /** Start the runtime on a loopback port and health-gate it. */
  async start({ port = 4123, env = {} } = {}) {
    if (this.process) return { baseUrl: this.baseUrl, port: this.port, reused: true }
    if (!this.isInstalled()) await this.install()
    if (!this.spawnImpl) throw new Error('No process runner is configured for the local CodePlans runtime')
    this.port = port
    this.baseUrl = `http://127.0.0.1:${port}`
    const childEnv = {
      ...env,
      NODE_ENV: 'production',
      PORT: String(port),
      DATABASE_PATH: path.join(this.dataDir, 'codeplans.db'),
      CODEPLANS_DATA_DIR: this.dataDir,
      HOSTNAME: '127.0.0.1',
    }
    this.process = this.spawnImpl({ appDir: this.appDir, env: childEnv, dataDir: this.dataDir, version: this.release.version })
    if (this.healthCheck) await this.healthCheck(this.baseUrl)
    this.log(`local CodePlans ${this.release.version} running at ${this.baseUrl}`)
    return { baseUrl: this.baseUrl, port: this.port, reused: false }
  }

  /**
   * Create the local account, mint TWO keys and create the first product (via
   * the injected bootstrap handler): a review-scoped key for the voice endpoint
   * (reads + review decisions) and an author-scoped key for writes on
   * /api/mcp/mcp. The bootstrap handler returns { reviewApiKey, authorApiKey,
   * productId } (apiKey/writeApiKey are accepted as aliases).
   */
  async bootstrapInstance({ projectName, email = 'local@calvin.local' } = {}) {
    if (!this.baseUrl) throw new Error('Start the local CodePlans runtime first')
    if (!this.bootstrap) throw new Error('No bootstrap handler is configured')
    const result = (await this.bootstrap({ baseUrl: this.baseUrl, dataDir: this.dataDir, projectName, email })) || {}
    const reviewApiKey = result.reviewApiKey || result.apiKey || null
    const authorApiKey = result.authorApiKey || result.writeApiKey || null
    return {
      baseUrl: this.baseUrl,
      mcpUrl: `${this.baseUrl}/api/mcp/voice/mcp`,
      writeMcpUrl: `${this.baseUrl}/api/mcp/mcp`,
      ...result,
      reviewApiKey,
      authorApiKey,
    }
  }

  /** Stop the runtime. Data (dataDir) is kept; binaries stay until uninstall. */
  stop() {
    try {
      this.process?.kill?.()
    } catch {
      /* already gone */
    }
    this.process = null
  }

  /** Uninstall: remove the installed binaries/tarball; keep data unless keepData=false. */
  uninstall({ keepData = true } = {}) {
    this.stop()
    fs.rmSync(this.versionDir, { recursive: true, force: true })
    if (!keepData) fs.rmSync(this.dataDir, { recursive: true, force: true })
  }
}
