import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createClaudeCodeHarnessConnector,
  createTranscriptAdapter,
  summarizeSessionJsonl,
  transcriptsDir,
  encodeProjectDir,
} from '../connectors/claude-code.mjs'
import { ConnectorRegistry } from '../connectors/contracts.mjs'

const STREAM = [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', cwd: '/repo/app' }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Looking at the auth module.' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/repo/app/auth.js' } }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/repo/app/auth.js' } }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } }),
  JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sess-1', result: 'Added the v2 route.' }),
  'not json at all',
].join('\n')

test('summarizeSessionJsonl extracts session, tools, files, last message and status', () => {
  const info = summarizeSessionJsonl(STREAM)
  assert.equal(info.sessionId, 'sess-1')
  assert.equal(info.status, 'done')
  assert.deepEqual(info.tools.map((t) => t.name), ['Read', 'Edit'])
  assert.deepEqual(info.filesTouched, ['/repo/app/auth.js'])
  assert.equal(info.lastMessage, 'Added the v2 route.')
  assert.equal(summarizeSessionJsonl('').status, 'idle')
  // A tool_use with no matching tool_result means the session is still running.
  const running = summarizeSessionJsonl(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'ls' } }] } }))
  assert.equal(running.status, 'running')
})

test('transcript adapter lists sessions from the Claude Code transcript folder', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-harness-test-'))
  const cwd = '/repo/app'
  const dir = transcriptsDir(cwd, { home, configDir: null })
  assert.equal(path.basename(dir), encodeProjectDir(cwd))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'sess-1.jsonl'), STREAM)
  const adapter = createTranscriptAdapter({ home, configDir: null })
  const sessions = adapter.listSessions(cwd)
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].sessionId, 'sess-1')
  assert.equal(sessions[0].status, 'done')
  const one = adapter.getSession(cwd, 'sess-1')
  assert.deepEqual(one.filesTouched, ['/repo/app/auth.js'])
  assert.equal(adapter.getSession(cwd, 'missing'), null)
})

test('harness connector: read-only tools work, hand-off requires a runner and keeps permissions safe', async () => {
  const calls = []
  const adapter = {
    detect: () => ({ available: true, detail: 'fixture harness' }),
    listSessions: () => [{ sessionId: 'sess-1', status: 'done', lastMessage: 'Added the v2 route.', lastTimestamp: '2026-12-19T20:00:00Z' }],
    getSession: () => ({ sessionId: 'sess-1', status: 'done', filesTouched: ['/repo/app/auth.js'], tools: [{ name: 'Edit', target: '/repo/app/auth.js' }] }),
    startSession: async (opts) => { calls.push(opts); return { sessionId: 'sess-new', status: 'running' } },
    resumeSession: async (opts) => { calls.push(opts); return { sessionId: opts.sessionId, status: 'running' } },
    stopSession: async (opts) => { calls.push(opts); return { stopped: true } },
  }
  const connector = createClaudeCodeHarnessConnector({ adapter, cwd: '/repo/app' })
  assert.equal(connector.kind, 'harness')
  assert.equal(connector.hasCapability('observe'), true)
  assert.equal(connector.hasCapability('hand-off'), true)
  assert.equal(connector.tool('start_session').mode, 'write')
  assert.equal(connector.tool('list_sessions').mode, 'read')

  const list = await connector.callTool('list_sessions', {})
  assert.equal(list.length, 1)
  const changes = await connector.callTool('get_session_changes', { sessionId: 'sess-1' })
  assert.deepEqual(changes.filesTouched, ['/repo/app/auth.js'])

  const started = await connector.callTool('start_session', { prompt: 'Fix the auth redirect', allowedTools: ['Read', 'Edit'] })
  assert.equal(started.sessionId, 'sess-new')
  assert.equal(calls[0].permissionMode, 'default')
  assert.deepEqual(calls[0].allowedTools, ['Read', 'Edit'])
  // No skip-permission flags exist in the toolset.
  const names = connector.tools.map((t) => t.name)
  assert.equal(names.some((n) => /skip|dangerous|bypass/i.test(n)), false)

  // Without a runner, hand-off degrades with a clear message.
  const noRunner = createClaudeCodeHarnessConnector({ adapter: createTranscriptAdapter({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'calvin-norunner-')) }), cwd: '/repo/app' })
  await assert.rejects(() => noRunner.callTool('start_session', { prompt: 'x' }), /No Claude Code runner is configured/)
  assert.equal(noRunner.tool('start_session').mode, 'write')
  assert.equal(new ConnectorRegistry({ connectors: [noRunner] }).hasCapability('harness', 'observe'), true)
})
