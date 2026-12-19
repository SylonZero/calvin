/**
 * Loopback secrets endpoint for the desktop shell.
 *
 * The orchestrator runs as a Node sidecar (ELECTRON_RUN_AS_NODE) and cannot
 * call Electron's safeStorage itself, so the Desktop Shell exposes a tiny
 * 127.0.0.1 HTTP server guarded by a per-run bearer token. The orchestrator
 * uses it to move API keys into the OS keychain the moment they are saved and
 * to read them back when it needs a provider.
 */
import http from 'node:http'
import crypto from 'node:crypto'

export function createSecretsServer({ store, token = crypto.randomBytes(24).toString('hex') }) {
  if (!store) throw new Error('createSecretsServer needs a SecretStore')
  const server = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { ok: false, error: 'unauthorized' })
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'POST' && url.pathname === '/secrets') {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        try {
          const { name, value } = JSON.parse(body || '{}')
          if (!name || typeof value !== 'string' || !value) return send(400, { ok: false, error: 'name and value are required' })
          if (!store.available()) return send(503, { ok: false, error: 'OS keychain is not available' })
          const ref = store.set(name, value)
          return send(200, { ok: true, ref })
        } catch (err) {
          return send(500, { ok: false, error: err?.message || String(err) })
        }
      })
      return
    }
    if (req.method === 'GET' && url.pathname.startsWith('/secrets/')) {
      const name = decodeURIComponent(url.pathname.slice('/secrets/'.length))
      const value = store.get(name)
      if (value == null) return send(404, { ok: false, error: 'not found' })
      return send(200, { ok: true, value })
    }
    if (req.method === 'GET' && url.pathname === '/secrets') {
      return send(200, { ok: true, names: store.names() })
    }
    return send(404, { ok: false, error: 'not found' })
  })
  return {
    server,
    token,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))
      })
    },
    stop() {
      try {
        server.close()
      } catch {
        /* already closed */
      }
    },
  }
}
