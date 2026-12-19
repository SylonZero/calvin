/**
 * Claude Code harness connector (first harness connector).
 *
 * Phase 1 (read-only): detect the harness, list sessions, read what a session
 * is doing and what changed. Phase 2 (hand-off): start, resume and stop a
 * Claude Code session for a task, after the engine's read-back and explicit
 * yes. The connector never passes a flag that skips the harness's permission
 * prompts and never auto-approves its tools.
 *
 * The adapter is injected: the default adapter reads Claude Code transcript
 * files (~/.claude/projects/<cwd-encoded>/<session-id>.jsonl) best-effort and
 * starts sessions through the Agent SDK / headless CLI when available; tests
 * pass a fixture adapter.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn as nodeSpawn, spawnSync } from 'node:child_process'
import { defineConnector, defineTool } from './contracts.mjs'

/** Encode a working directory the way Claude Code names its transcript folder. */
export function encodeProjectDir(cwd) {
  return String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-')
}

export function transcriptsDir(cwd, { home = os.homedir(), configDir = process.env.CLAUDE_CONFIG_DIR || null } = {}) {
  const base = configDir || path.join(home, '.claude')
  return path.join(base, 'projects', encodeProjectDir(cwd))
}

/**
 * Parse a Claude Code stream-json / transcript JSONL text into a compact
 * activity summary: session id, tool calls, files touched, last message, status.
 */
export function summarizeSessionJsonl(text) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim())
  let sessionId = null
  let cwd = null
  let lastMessage = ''
  let lastTimestamp = null
  let pendingToolUse = null
  const tools = []
  const filesTouched = new Set()
  let resultSubtype = null
  for (const line of lines) {
    let m
    try {
      m = JSON.parse(line)
    } catch {
      continue // the transcript format is internal; skip unparseable lines
    }
    const ts = m.timestamp || null
    if (ts) lastTimestamp = ts
    if (m.sessionId || m.session_id) sessionId = sessionId || m.sessionId || m.session_id
    if (m.cwd) cwd = cwd || m.cwd
    // stream-json event shape
    if (m.type === 'system' && m.subtype === 'init') {
      sessionId = m.session_id || sessionId
      cwd = m.cwd || cwd
    }
    if (m.type === 'result') {
      resultSubtype = m.subtype || (m.is_error ? 'error' : 'success')
      if (typeof m.result === 'string' && m.result) lastMessage = m.result
    }
    const content = m.message?.content ?? m.content
    const blocks = Array.isArray(content) ? content : []
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue
      if (b.type === 'text' && b.text) lastMessage = b.text
      if (b.type === 'tool_use') {
        const name = b.name || 'tool'
        const input = b.input || {}
        const target = input.file_path || input.path || input.command || input.pattern || null
        tools.push({ name, target, id: b.id || null })
        if (input.file_path || input.path) filesTouched.add(input.file_path || input.path)
        pendingToolUse = { name, id: b.id || null }
      }
      if (b.type === 'tool_result' && pendingToolUse && (!b.tool_use_id || b.tool_use_id === pendingToolUse.id)) {
        pendingToolUse = null
      }
    }
  }
  const status = resultSubtype ? (resultSubtype === 'success' ? 'done' : 'error') : pendingToolUse ? 'running' : 'idle'
  return {
    sessionId,
    cwd,
    status,
    tools,
    filesTouched: [...filesTouched],
    lastMessage: String(lastMessage || '').slice(0, 500),
    lastTimestamp,
    resultSubtype,
  }
}

/**
 * The real Claude Code runner: starts headless sessions with the documented
 * CLI (`claude -p --output-format stream-json --verbose --permission-mode
 * default --allowedTools ...`) and resumes them with `--resume <session-id>`.
 *
 * Safety: only `permissionMode: 'default'` is accepted (the harness keeps its
 * own permission prompts); no skip-permission flag is ever added.
 */
export function createClaudeRunner({ bin = 'claude', spawnImpl = nodeSpawn, apiKey = null, env = process.env, detectImpl = null } = {}) {
  const children = new Map()
  const ALLOWED_PERMISSION_MODES = new Set(['default'])

  function buildArgs({ prompt, allowedTools = [], sessionId = null, permissionMode = 'default' }) {
    const mode = permissionMode || 'default'
    if (!ALLOWED_PERMISSION_MODES.has(mode)) throw new Error(`permission mode "${mode}" is not allowed — Calvin never skips Claude Code's permission prompts`)
    const args = ['-p', String(prompt || ''), '--output-format', 'stream-json', '--verbose', '--permission-mode', mode]
    if (Array.isArray(allowedTools) && allowedTools.length) args.push('--allowedTools', allowedTools.join(','))
    if (sessionId) args.push('--resume', String(sessionId))
    if (args.some((a) => /dangerously|skip.?permission|bypass/i.test(String(a)))) throw new Error('refusing to pass a permission-skipping flag to Claude Code')
    return args
  }

  function run({ cwd, prompt, allowedTools = [], sessionId = null, permissionMode = 'default' }) {
    const args = buildArgs({ prompt, allowedTools, sessionId, permissionMode })
    const childEnv = { ...env }
    if (apiKey) childEnv.ANTHROPIC_API_KEY = apiKey
    const child = spawnImpl(bin, args, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    let sessionIdOut = sessionId
    let summary = { status: 'running', tools: [], filesTouched: [], lastMessage: '' }
    let buffer = ''
    let settled = false
    const done = new Promise((resolve) => {
      const finish = () => {
        if (settled) return
        settled = true
        resolve(summary)
      }
      child.stdout?.on?.('data', (chunk) => {
        buffer += String(chunk)
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() || ''
        for (const line of lines) {
          let m
          try {
            m = JSON.parse(line)
          } catch {
            continue
          }
          if (m.type === 'system' && m.subtype === 'init' && m.session_id) sessionIdOut = m.session_id
          if (m.type === 'result') {
            summary = { ...summary, status: m.is_error || m.subtype !== 'success' ? 'error' : 'done', lastMessage: String(m.result || '').slice(0, 500) }
          }
          const blocks = Array.isArray(m.message?.content) ? m.message.content : []
          for (const b of blocks) {
            if (b?.type === 'tool_use') summary.tools.push({ name: b.name, target: b.input?.file_path || b.input?.path || b.input?.command || null })
            if (b?.type === 'text' && b.text) summary.lastMessage = String(b.text).slice(0, 500)
          }
        }
      })
      child.stderr?.on?.('data', () => {})
      child.on?.('error', (err) => {
        summary = { ...summary, status: 'error', lastMessage: `Claude Code failed to start: ${err?.message || err}` }
        finish()
      })
      child.on?.('close', () => finish())
    })
    const entry = { child, done, sessionId: sessionIdOut }
    if (sessionIdOut) children.set(sessionIdOut, entry)
    // Capture the session id from the init event without waiting for the whole run.
    const initWait = new Promise((resolve) => {
      const check = () => {
        if (sessionIdOut) return resolve(sessionIdOut)
        if (settled) return resolve(sessionIdOut)
        setTimeout(check, 25)
      }
      check()
      setTimeout(() => resolve(sessionIdOut), 10_000)
    })
    return { entry, sessionId: initWait, done }
  }

  return {
    detect() {
      if (detectImpl) return detectImpl()
      const probe = spawnSync('which', [bin], { encoding: 'utf8' })
      const found = probe.status === 0 && String(probe.stdout || '').trim()
      return { available: Boolean(found), detail: found ? `Claude Code found at ${String(probe.stdout).trim()}` : 'Claude Code was not found on PATH' }
    },
    async startSession({ cwd, prompt, allowedTools = [], permissionMode = 'default' }) {
      const { entry, sessionId, done } = run({ cwd, prompt, allowedTools, permissionMode })
      const id = await sessionId
      if (id) children.set(id, entry)
      return { sessionId: id || 'pending', status: 'running', done }
    },
    async resumeSession({ cwd, sessionId, prompt, allowedTools = [], permissionMode = 'default' }) {
      const { entry, done } = run({ cwd, prompt, allowedTools, sessionId, permissionMode })
      children.set(sessionId, entry)
      return { sessionId, status: 'running', done }
    },
    async stopSession({ sessionId }) {
      const entry = children.get(sessionId)
      if (entry?.child?.kill) entry.child.kill()
      children.delete(sessionId)
      return { stopped: Boolean(entry), sessionId }
    },
  }
}

/** Default adapter: reads transcript files and delegates start/resume to an injected runner. */
export function createTranscriptAdapter({ home = os.homedir(), configDir = null, runner = null } = {}) {
  const readSessionFile = (cwd, sessionId) => {
    const file = path.join(transcriptsDir(cwd, { home, configDir }), `${sessionId}.jsonl`)
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  }
  return {
    detect() {
      if (runner?.detect) return runner.detect()
      return { available: false, detail: 'Claude Code runner is not configured' }
    },
    listSessions(cwd) {
      const dir = transcriptsDir(cwd, { home, configDir })
      if (!fs.existsSync(dir)) return []
      return fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => {
          const id = f.slice(0, -6)
          const info = summarizeSessionJsonl(fs.readFileSync(path.join(dir, f), 'utf8'))
          return { sessionId: id, cwd, status: info.status, lastMessage: info.lastMessage, lastTimestamp: info.lastTimestamp, file: path.join(dir, f) }
        })
        .sort((a, b) => String(b.lastTimestamp || '').localeCompare(String(a.lastTimestamp || '')))
    },
    getSession(cwd, sessionId) {
      const text = readSessionFile(cwd, sessionId)
      if (!text) return null
      return { sessionId, cwd, ...summarizeSessionJsonl(text) }
    },
    async startSession({ cwd, prompt, allowedTools = [] }) {
      if (!runner?.startSession) throw new Error('No Claude Code runner is configured — connect Claude Code first')
      return runner.startSession({ cwd, prompt, allowedTools, permissionMode: 'default' })
    },
    async resumeSession({ cwd, sessionId, prompt }) {
      if (!runner?.resumeSession) throw new Error('No Claude Code runner is configured — connect Claude Code first')
      return runner.resumeSession({ cwd, sessionId, prompt })
    },
    async stopSession({ cwd, sessionId }) {
      if (runner?.stopSession) return runner.stopSession({ cwd, sessionId })
      return { stopped: true, sessionId }
    },
  }
}

/**
 * Create the Claude Code harness connector.
 * `adapter` defaults to the transcript adapter; `cwd` is the project repo path.
 */
export function createClaudeCodeHarnessConnector({ adapter = null, cwd = process.cwd(), id = 'claude-code', projectId = null, capabilities = null } = {}) {
  const a = adapter || createTranscriptAdapter()
  const tools = [
    defineTool({
      name: 'detect',
      kind: 'harness',
      capability: 'observe',
      description: 'Check whether Claude Code is available',
      handler: async () => a.detect(),
    }),
    defineTool({
      name: 'list_sessions',
      kind: 'harness',
      capability: 'observe',
      description: 'List Claude Code sessions for the project repo (which sessions exist)',
      handler: async ({ cwd: c } = {}) => a.listSessions(c || cwd),
    }),
    defineTool({
      name: 'get_session',
      kind: 'harness',
      capability: 'observe',
      description: 'Get one Claude Code session: status, tools, files touched, last message',
      handler: async ({ sessionId, cwd: c } = {}) => a.getSession(c || cwd, sessionId),
    }),
    defineTool({
      name: 'get_session_changes',
      kind: 'harness',
      capability: 'observe',
      description: 'What a Claude Code session changed: files touched, tool calls, commits/PRs',
      handler: async ({ sessionId, cwd: c } = {}) => {
        const info = a.getSession(c || cwd, sessionId)
        if (!info) return { sessionId, filesTouched: [], tools: [] }
        return { sessionId, status: info.status, filesTouched: info.filesTouched || [], tools: info.tools || [], lastMessage: info.lastMessage || '' }
      },
    }),
    defineTool({
      name: 'start_session',
      kind: 'harness',
      capability: 'hand-off',
      mode: 'write',
      title: 'Start a Claude Code session',
      description: 'Hand a task to Claude Code: start a session in the project repo (read-back + explicit yes; permission mode default, curated allowedTools only)',
      handler: async ({ prompt, allowedTools = [], cwd: c } = {}) => a.startSession({ cwd: c || cwd, prompt, allowedTools, permissionMode: 'default' }),
    }),
    defineTool({
      name: 'resume_session',
      kind: 'harness',
      capability: 'hand-off',
      mode: 'write',
      title: 'Resume a Claude Code session',
      description: 'Send a follow-up prompt to an existing Claude Code session',
      handler: async ({ sessionId, prompt, cwd: c } = {}) => a.resumeSession({ cwd: c || cwd, sessionId, prompt }),
    }),
    defineTool({
      name: 'stop_session',
      kind: 'harness',
      capability: 'hand-off',
      mode: 'write',
      title: 'Stop a Claude Code session',
      description: 'Stop a Claude Code session Calvin started',
      handler: async ({ sessionId, cwd: c } = {}) => a.stopSession({ cwd: c || cwd, sessionId }),
    }),
  ]
  const caps = capabilities || ['observe', 'hand-off']
  const connector = defineConnector({
    id,
    kind: 'harness',
    provider: 'claude-code',
    capabilities: caps,
    tools,
    callTool: (name, args) => {
      const tool = tools.find((t) => t.name === name)
      if (!tool) throw new Error(`"${name}" is not in the claude-code harness toolset`)
      return tool.handler(args)
    },
    status: () => a.detect(),
  })
  return Object.assign(connector, { projectId, cwd })
}
