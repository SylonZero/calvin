#!/usr/bin/env node
/**
 * Voice assistant web server.
 *
 * Serves the push-to-talk UI and a small JSON API:
 *   GET  /api/config                — available demo users (no secrets)
 *   POST /api/session               — start a session { userId } or { apiKey }
 *   POST /api/utterance             — { sessionId, text } → speech, detail, toolCalls, state
 *   POST /api/reset                 — { sessionId }
 *
 * Config (env):
 *   PORT                  default 4177
 *   CODEPLANS_MCP_URL     default http://localhost:4123/api/mcp/mcp
 *   CODEPLANS_KEYS_FILE   default ../codeplans-local/local-api-keys.json
 */

import http from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import crypto from 'node:crypto'
import { CodePlansClient } from './mcp-client.mjs'
import { Orchestrator } from './orchestrator.mjs'
import { LocalInferenceClient } from './inference-client.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PUBLIC_DIR = path.join(ROOT, 'public')

const PORT = Number(process.env.PORT || 4177)
const MCP_URL = process.env.CODEPLANS_MCP_URL || 'http://localhost:4123/api/mcp/mcp'
const KEYS_FILE = process.env.CODEPLANS_KEYS_FILE || path.resolve(ROOT, '..', 'codeplans-local', 'local-api-keys.json')
const VOICE_WS_URL = process.env.VOICE_WS_URL || `ws://localhost:${process.env.VOICE_PORT || 4180}`
// Desktop / single-key mode: one CodePlans API key from the environment is
// offered as an "api-key" session in addition to any demo keys file.
const ENV_API_KEY = (process.env.CODEPLANS_API_KEY || '').trim()
// Optional local inference (v0.2.0): the voice sidecar's MLX endpoints.
const INFERENCE_ENABLED = ['1', 'true', 'yes', 'on'].includes((process.env.INFERENCE_ENABLED || '').trim().toLowerCase())
const INFERENCE_URL = (process.env.INFERENCE_URL || `http://127.0.0.1:${process.env.VOICE_PORT || 4180}`).replace(/\/$/, '')
const INFERENCE_MODEL = process.env.INFERENCE_MODEL || 'mlx-community/Qwen2.5-3B-Instruct-4bit'
const inferenceClient = INFERENCE_ENABLED
  ? new LocalInferenceClient({
      url: INFERENCE_URL,
      model: INFERENCE_MODEL,
      timeoutMs: Number(process.env.INFERENCE_TIMEOUT_MS || 12000),
    })
  : null

/** @type {Map<string, { orchestrator: Orchestrator, user: object }>} */
const sessions = new Map()

function loadKeyEntries() {
  if (!existsSync(KEYS_FILE)) return []
  try {
    const raw = JSON.parse(readFileSync(KEYS_FILE, 'utf8'))
    return Object.entries(raw).map(([label, v]) => {
      const name = v.name || label
      const [fullName, rolePart] = label.split(' (')
      const role = rolePart ? rolePart.replace(/\)$/, '') : ''
      const email = `${fullName.toLowerCase().replace(/\s+/g, '.')}@codeplans.local`
      return { id: fullName.toLowerCase().replace(/\s+/g, '-'), label, name: fullName, role, email, userId: v.userId, key: v.key }
    })
  } catch (err) {
    console.error?.('Could not read keys file:', err?.message)
    return []
  }
}

const keyEntries = loadKeyEntries()

function publicUsers() {
  const users = keyEntries.map(({ id, name, role, email }) => ({ id, name, role, email }))
  if (ENV_API_KEY) {
    users.push({
      id: 'api-key',
      name: process.env.CODEPLANS_USER_NAME || 'API key user',
      role: 'API key session',
      email: process.env.CODEPLANS_USER_EMAIL || null,
    })
  }
  return users
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(text)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 256 * 1024) throw new Error('Body too large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('Invalid JSON body')
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : urlPath
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel))
  if (!filePath.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'Forbidden' })
  try {
    const info = await stat(filePath)
    if (!info.isFile()) throw new Error('not a file')
    const data = await readFile(filePath)
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    })
    res.end(data)
  } catch {
    sendJson(res, 404, { error: 'Not found' })
  }
}

async function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/config') {
    return sendJson(res, 200, {
      mcpUrl: MCP_URL,
      voiceUrl: VOICE_WS_URL,
      inference: { enabled: INFERENCE_ENABLED, model: INFERENCE_MODEL },
      users: publicUsers(),
      hasKeysFile: keyEntries.length > 0,
    })
  }

  if (req.method === 'POST' && url.pathname === '/api/session') {
    const body = await readBody(req)
    let user
    let apiKey
    if (body.userId === 'api-key') {
      if (!ENV_API_KEY) return sendJson(res, 404, { error: 'No API key configured (CODEPLANS_API_KEY)' })
      user = {
        name: process.env.CODEPLANS_USER_NAME || 'API key user',
        email: process.env.CODEPLANS_USER_EMAIL || null,
        role: 'API key session',
      }
      apiKey = ENV_API_KEY
    } else if (body.userId) {
      const entry = keyEntries.find((e) => e.id === body.userId)
      if (!entry) return sendJson(res, 404, { error: `Unknown demo user: ${body.userId}` })
      user = { name: entry.name, email: entry.email, userId: entry.userId, role: entry.role }
      apiKey = entry.key
    } else if (body.apiKey) {
      apiKey = String(body.apiKey).trim()
      if (!apiKey.startsWith('cpk_')) return sendJson(res, 400, { error: 'API keys start with cpk_' })
      user = { name: body.name || 'API key user', email: body.email || null, role: body.role || null }
    } else {
      return sendJson(res, 400, { error: 'Provide userId or apiKey' })
    }
    const client = new CodePlansClient({ url: MCP_URL, apiKey })
    const orchestrator = new Orchestrator({ client, user, inference: inferenceClient })
    const sessionId = crypto.randomUUID()
    sessions.set(sessionId, { orchestrator, user, createdAt: Date.now() })
    // Verify the key works before handing back the session.
    try {
      await client.listTools()
    } catch (err) {
      sessions.delete(sessionId)
      return sendJson(res, 502, { error: `CodePlans connection failed: ${err?.message || err}` })
    }
    return sendJson(res, 200, { sessionId, user, state: orchestratorState(orchestrator) })
  }

  if (req.method === 'POST' && url.pathname === '/api/utterance') {
    const body = await readBody(req)
    const session = sessions.get(body.sessionId)
    if (!session) return sendJson(res, 404, { error: 'Session not found — start a session first' })
    const text = String(body.text || '').trim()
    if (!text) return sendJson(res, 400, { error: 'text is required' })
    const result = await session.orchestrator.handle(text)
    return sendJson(res, 200, result)
  }

  if (req.method === 'POST' && url.pathname === '/api/reset') {
    const body = await readBody(req)
    const session = sessions.get(body.sessionId)
    if (!session) return sendJson(res, 404, { error: 'Session not found' })
    session.orchestrator.reset()
    return sendJson(res, 200, { ok: true, state: orchestratorState(session.orchestrator) })
  }

  return sendJson(res, 404, { error: 'Not found' })
}

function orchestratorState(orchestrator) {
  const ctx = orchestrator.ctx
  return {
    user: ctx.user,
    lens: ctx.lens || ctx.defaultLens,
    lenses: ctx.lenses,
    defaultLens: ctx.defaultLens,
    product: ctx.activeProduct,
    asset: ctx.activeAsset,
    focus: ctx.focusReview ? { title: ctx.focusReview.title, subjectType: ctx.focusReview.subjectType, version: ctx.focusReview.version } : null,
    pendingConfirmation: ctx.pendingConfirmation
      ? { title: ctx.pendingConfirmation.title, decision: ctx.pendingConfirmation.decision, version: ctx.pendingConfirmation.version, expiresAt: ctx.pendingConfirmation.expiresAt }
      : null,
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url)
    if (req.method === 'GET') return await serveStatic(res, url.pathname)
    return sendJson(res, 405, { error: 'Method not allowed' })
  } catch (err) {
    sendJson(res, 500, { error: err?.message || 'Server error' })
  }
})

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => {
    console.log(`CodePlans Voice Assistant → http://localhost:${PORT}`)
    console.log(`CodePlans MCP: ${MCP_URL}`)
    console.log(`Demo users: ${keyEntries.length ? keyEntries.map((e) => e.id).join(', ') : 'none (use an API key)'}`)
  })
}

export { server, sessions }
