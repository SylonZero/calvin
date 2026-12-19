import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createAppServer } from '../../../libs/infrastructure/server/http-server.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'
import { openDatabase, listProjects } from '../../../libs/infrastructure/db/index.mjs'

async function startApp(t, opts = {}) {
  const app = createAppServer({
    appId: 'calvin',
    appName: 'Calvin',
    publicDirs: [],
    demoKeysFile: null,
    settingsFile: null,
    env: { CODEPLANS_MCP_URL: 'http://127.0.0.1:1/x', CODEPLANS_API_KEY: 'cpk_test' },
    Orchestrator,
    ...opts,
  })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  t.after(() => app.server.close())
  return { base: `http://127.0.0.1:${app.server.address().port}`, app }
}

async function jsonReq(url, method, body) {
  const res = await fetch(url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, data: await res.json() }
}

test('project registry: the wizard creates a project and makes it active', async (t) => {
  const db = openDatabase()
  t.after(() => db.close())
  const { base } = await startApp(t, { db })
  const created = await jsonReq(`${base}/api/projects`, 'POST', { name: 'My first project', repoPath: '/Users/alex/code/app' })
  assert.equal(created.status, 200)
  assert.equal(created.data.project.name, 'My first project')
  assert.equal(created.data.active.id, created.data.project.id)
  const listed = await jsonReq(`${base}/api/projects`, 'GET')
  assert.equal(listed.data.projects.length, 1)
  assert.equal(listProjects(db.db).length, 1)

  const missing = await jsonReq(`${base}/api/projects`, 'POST', { repoPath: '/x' })
  assert.equal(missing.status, 400)
})

test('local CodePlans setup endpoint runs the injected runtime and degrades when not configured', async (t) => {
  const calls = []
  const runtime = {
    async start(opts) {
      calls.push({ start: opts })
      return { baseUrl: 'http://127.0.0.1:4123', port: 4123, reused: false }
    },
    async bootstrapInstance(opts) {
      calls.push({ bootstrap: opts })
      return { apiKey: 'cpk_local', productId: 'p-1', mcpUrl: 'http://127.0.0.1:4123/api/mcp/voice/mcp', writeMcpUrl: 'http://127.0.0.1:4123/api/mcp/mcp' }
    },
  }
  const { base } = await startApp(t, { localCodePlans: runtime })
  const res = await jsonReq(`${base}/api/local-codeplans/setup`, 'POST', { projectName: 'Demo', port: 4123 })
  assert.equal(res.status, 200)
  assert.equal(res.data.ok, true)
  assert.equal(res.data.apiKey, 'cpk_local')
  assert.equal(calls[0].start.port, 4123)
  assert.equal(calls[1].bootstrap.projectName, 'Demo')

  const bare = await startApp(t)
  const none = await jsonReq(`${bare.base}/api/local-codeplans/setup`, 'POST', {})
  assert.equal(none.status, 503)
  assert.match(none.data.error, /not configured/)
})

test('harness detection reports whether Claude Code is on PATH', async (t) => {
  const { base } = await startApp(t)
  const res = await jsonReq(`${base}/api/harness/detect`, 'GET')
  assert.equal(res.status, 200)
  assert.equal(res.data.harness, 'claude-code')
  assert.equal(typeof res.data.available, 'boolean')
  assert.equal(typeof res.data.detail, 'string')
})
