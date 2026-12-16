/**
 * Sidecar manager — spawns the Node orchestrator and the Python speech
 * service, appends their output to per-sidecar log files, keeps a short tail
 * for error dialogs, and stops them cleanly on quit.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

/** True when the URL answers with any non-5xx HTTP status. */
export function httpCheck(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false
    const done = (ok) => {
      if (!settled) {
        settled = true
        resolve(ok)
      }
    }
    const req = http.get(url, (res) => {
      res.resume()
      done(res.statusCode >= 200 && res.statusCode < 500)
    })
    req.on('error', () => done(false))
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      done(false)
    })
  })
}

/** Poll a URL until it answers or the timeout expires. */
export async function waitForHttp(url, { timeoutMs = 30000, intervalMs = 250, shouldAbort } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (shouldAbort?.()) return false
    if (await httpCheck(url)) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}

const TAIL_LINES = 25

export class SidecarManager {
  constructor({ logsDir, onUnexpectedExit } = {}) {
    this.logsDir = logsDir
    this.onUnexpectedExit = onUnexpectedExit
    this.children = new Map()
    this.tails = new Map()
    this.logFiles = new Map()
    this.stopping = false
  }

  start(name, spec) {
    fs.mkdirSync(this.logsDir, { recursive: true })
    const logFile = path.join(this.logsDir, `${name}.log`)
    this.logFiles.set(name, logFile)
    const stream = fs.createWriteStream(logFile, { flags: 'a' })
    stream.write(`\n--- ${new Date().toISOString()} starting ${spec.label}: ${spec.command} ${spec.args.join(' ')} ---\n`)

    const lines = []
    const remember = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue
        lines.push(line)
        if (lines.length > TAIL_LINES) lines.shift()
      }
      this.tails.set(name, lines.join('\n'))
    }

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (d) => {
      stream.write(d)
      remember(d)
    })
    child.stderr.on('data', (d) => {
      stream.write(d)
      remember(d)
    })
    child.on('error', (err) => {
      stream.write(`spawn error: ${err.message}\n`)
      if (!this.stopping) this.onUnexpectedExit?.(name, `failed to start: ${err.message}`)
    })
    child.on('exit', (code, signal) => {
      stream.write(`--- exited code=${code} signal=${signal} ---\n`)
      stream.end()
      if (this.children.get(name) === child) this.children.delete(name)
      if (!this.stopping && !this._stopping && code !== 0 && code !== null) {
        this.onUnexpectedExit?.(name, `exited with code ${code}`)
      }
    })
    this.children.set(name, child)
    return child
  }

  tailOf(name) {
    return this.tails.get(name) || ''
  }

  logFileOf(name) {
    return this.logFiles.get(name) || ''
  }

  isRunning(name) {
    return this.children.has(name)
  }

  /** SIGTERM every sidecar, wait up to graceMs, then SIGKILL any survivors. */
  async stopAll(graceMs = 3000) {
    this.stopping = true
    const entries = [...this.children.entries()]
    for (const [, child] of entries) {
      try {
        child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
    }
    const deadline = Date.now() + graceMs
    while (this.children.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
    }
    for (const [, child] of entries) {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }
  }
}
