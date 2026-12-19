import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LocalCodePlansRuntime, sha256Hex, verifySha256, CODE_PLANS_RELEASE } from '../local-codeplans/runtime.mjs'

const TARBALL = Buffer.from('fake-codeplans-tarball-v0.7.16')
const DIGEST = sha256Hex(TARBALL)

function fakeFetch(calls, body = TARBALL, ok = true) {
  return async (url) => {
    calls.push(url)
    return { ok, status: ok ? 200 : 500, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) }
  }
}

test('verifySha256 refuses a mismatch and accepts the pinned digest', () => {
  assert.equal(verifySha256(TARBALL, DIGEST), true)
  assert.throws(() => verifySha256(TARBALL, 'deadbeef'), /hash mismatch/)
  assert.throws(() => verifySha256(TARBALL, null), /No SHA-256 digest/)
})

test('runtime downloads once, verifies, caches, extracts, starts and stops', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-localcp-'))
  const downloads = []
  const extracted = []
  const spawned = []
  const health = []
  let killed = false
  const rt = new LocalCodePlansRuntime({
    userDataDir: dir,
    release: { version: '0.7.16', url: 'https://example.test/codeplans-0.7.16.tar.gz', sha256: DIGEST },
    fetchImpl: fakeFetch(downloads),
    extractImpl: async (tarball, appDir) => {
      extracted.push({ tarball, appDir })
      fs.writeFileSync(path.join(appDir, 'server.js'), '// fake')
    },
    spawnImpl: ({ appDir, env, dataDir }) => {
      spawned.push({ appDir, env, dataDir })
      return { kill: () => { killed = true } }
    },
    healthCheck: async (baseUrl) => health.push(baseUrl),
    bootstrap: async ({ baseUrl, projectName }) => ({ apiKey: 'cpk_local_secret', productId: 'p-1', projectName, baseUrl }),
  })
  assert.equal(rt.isInstalled(), false)
  const started = await rt.start({ port: 4321 })
  assert.equal(downloads.length, 1)
  assert.equal(extracted.length, 1)
  assert.equal(rt.isInstalled(), true)
  assert.equal(started.baseUrl, 'http://127.0.0.1:4321')
  assert.deepEqual(health, ['http://127.0.0.1:4321'])
  assert.equal(spawned[0].env.PORT, '4321')
  assert.equal(spawned[0].env.DATABASE_PATH, path.join(dir, 'local-codeplans', 'data', 'codeplans.db'))
  assert.equal(fs.existsSync(rt.tarballPath), true)

  const boot = await rt.bootstrapInstance({ projectName: 'Demo' })
  assert.equal(boot.mcpUrl, 'http://127.0.0.1:4321/api/mcp/voice/mcp')
  assert.equal(boot.writeMcpUrl, 'http://127.0.0.1:4321/api/mcp/mcp')
  assert.equal(boot.apiKey, 'cpk_local_secret')

  rt.stop()
  assert.equal(killed, true)

  // Restart reuses the cached tarball (re-verified) and the installed app: no second download.
  const rt2 = new LocalCodePlansRuntime({
    userDataDir: dir,
    release: { version: '0.7.16', url: 'https://example.test/codeplans-0.7.16.tar.gz', sha256: DIGEST },
    fetchImpl: fakeFetch(downloads),
    spawnImpl: () => ({ kill: () => {} }),
  })
  const again = await rt2.install()
  assert.equal(downloads.length, 1, 'cached tarball reused, not re-downloaded')
  assert.equal(again.version, '0.7.16')
  assert.equal(fs.existsSync(rt2.dataDir), true)
})

test('runtime refuses a tarball with the wrong hash and never runs it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-localcp-bad-'))
  const rt = new LocalCodePlansRuntime({
    userDataDir: dir,
    release: { version: '0.7.16', url: 'https://example.test/x.tar.gz', sha256: 'deadbeef' },
    fetchImpl: fakeFetch([]),
    spawnImpl: () => {
      throw new Error('must not spawn')
    },
  })
  await assert.rejects(() => rt.install(), /hash mismatch/)
  assert.equal(rt.isInstalled(), false)
  assert.equal(fs.existsSync(rt.tarballPath), false, 'a bad tarball is not cached')
})

test('runtime degrades clearly without a pinned URL, and uninstall keeps data by default', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-localcp-un-'))
  const rt = new LocalCodePlansRuntime({ userDataDir: dir, release: { version: '0.7.16', url: null, sha256: null } })
  await assert.rejects(() => rt.ensureTarball(), /No download URL is pinned/)
  assert.equal(CODE_PLANS_RELEASE.version, '0.7.16')

  // Uninstall: binaries go, data stays unless asked.
  fs.mkdirSync(rt.versionDir, { recursive: true })
  fs.mkdirSync(rt.dataDir, { recursive: true })
  fs.writeFileSync(path.join(rt.dataDir, 'codeplans.db'), 'data')
  rt.uninstall()
  assert.equal(fs.existsSync(rt.versionDir), false)
  assert.equal(fs.existsSync(path.join(rt.dataDir, 'codeplans.db')), true, 'data kept by default')
  rt.uninstall({ keepData: false })
  assert.equal(fs.existsSync(rt.dataDir), false)
})
