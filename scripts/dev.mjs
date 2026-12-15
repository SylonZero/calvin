#!/usr/bin/env node
/**
 * Run the two assistant services together for local development:
 *   - Node orchestrator + UI on :4177  (src/server.mjs)
 *   - Python Pipecat speech service on :4180  (voice/server.py)
 *
 * Prefixed output; Ctrl+C stops both. If the Python venv is missing the
 * orchestrator still starts (text-only mode). Refuses to start if a port is
 * already in use (e.g. the desktop app is running, since it owns its own
 * sidecars on the same ports).
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ASSISTANT = path.join(ROOT, 'voice-assistant')
const PYTHON = path.join(ASSISTANT, 'voice', '.venv', 'bin', 'python')
const VOICE_SCRIPT = path.join(ASSISTANT, 'voice', 'server.py')
const PORT = Number(process.env.PORT || 4177)
const VOICE_PORT = Number(process.env.VOICE_PORT || 4180)

const procs = []

function portInUse(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: '127.0.0.1' })
    const done = (inUse) => {
      sock.destroy()
      resolve(inUse)
    }
    sock.setTimeout(500, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

function run(name, command, args, env = {}) {
  const child = spawn(command, args, {
    cwd: ASSISTANT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const prefix = `[${name}]`
  const pipe = (stream, out) => {
    let buf = ''
    stream.on('data', (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        out.write(`${prefix} ${buf.slice(0, i)}\n`)
        buf = buf.slice(i + 1)
      }
    })
  }
  pipe(child.stdout, process.stdout)
  pipe(child.stderr, process.stderr)
  child.on('exit', (code, signal) => {
    console.log(`${prefix} exited (code=${code} signal=${signal})`)
    if (!shuttingDown) shutdown(code ?? 1)
  })
  procs.push(child)
  return child
}

let shuttingDown = false
function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  for (const child of procs) {
    try {
      child.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(code), 800)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

const [assistantBusy, voiceBusy] = await Promise.all([portInUse(PORT), portInUse(VOICE_PORT)])
const busy = []
if (assistantBusy) busy.push(`:${PORT} (orchestrator)`)
if (voiceBusy) busy.push(`:${VOICE_PORT} (speech service)`)
if (busy.length) {
  console.error(`[dev] cannot start: port already in use — ${busy.join(', ')}.`)
  console.error('[dev] Is the desktop app (npm run desktop) or another dev server running? Stop it, or set PORT / VOICE_PORT to different values.')
  process.exit(1)
}

console.log(`[dev] starting orchestrator on http://localhost:${PORT} …`)
const assistantEnv = {
  PORT: String(PORT),
  VOICE_PORT: String(VOICE_PORT),
  VOICE_WS_URL: `ws://localhost:${VOICE_PORT}`,
}
if (['1', 'true', 'yes', 'on'].includes((process.env.INFERENCE_ENABLED || '').toLowerCase())) {
  assistantEnv.INFERENCE_URL = process.env.INFERENCE_URL || `http://127.0.0.1:${VOICE_PORT}`
}
run('assistant', process.execPath, [path.join(ASSISTANT, 'src', 'server.mjs')], assistantEnv)

if (existsSync(PYTHON) && existsSync(VOICE_SCRIPT)) {
  console.log(`[dev] starting speech service on ws://localhost:${VOICE_PORT} …`)
  run('voice', PYTHON, [VOICE_SCRIPT], { VOICE_PORT: String(VOICE_PORT), NODE_URL: `http://localhost:${PORT}` })
} else {
  console.log('[dev] Python voice venv not found — starting text-only. Run `npm run setup:voice` to enable voice.')
}
