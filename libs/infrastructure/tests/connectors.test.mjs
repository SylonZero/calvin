import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defineTool, defineConnector, ConnectorRegistry, isForbiddenToolName } from '../connectors/contracts.mjs'
import { createCodePlansRegistryConnector } from '../connectors/codeplans.mjs'

test('forbidden tool names are rejected at declaration', () => {
  for (const bad of ['delete_spec', 'archive_asset', 'activate_spec', 'ship_release', 'skip-permissions', 'shell_exec', 'raw_mcp']) {
    assert.equal(isForbiddenToolName(bad), true, bad)
    assert.throws(() => defineTool({ name: bad, kind: 'registry', capability: 'read', handler: () => {} }), /forbidden/, bad)
  }
  for (const ok of ['get_spec', 'create_spec', 'record_design_note']) {
    assert.equal(isForbiddenToolName(ok), false, ok)
  }
})

test('defineTool validates kind, capability, mode and handler', () => {
  assert.throws(() => defineTool({ name: 'x', kind: 'nope', capability: 'read', handler: () => {} }), /kind/)
  assert.throws(() => defineTool({ name: 'x', kind: 'registry', capability: 'teleport', handler: () => {} }), /capability/)
  assert.throws(() => defineTool({ name: 'x', kind: 'registry', capability: 'read', mode: 'mutate', handler: () => {} }), /read or write/)
  assert.throws(() => defineTool({ name: 'x', kind: 'registry', capability: 'read', mode: 'write', handler: () => {} }), /write capability/)
  assert.throws(() => defineTool({ name: 'x', kind: 'registry', capability: 'read' }), /handler/)
  const t = defineTool({ name: 'get_spec', kind: 'registry', capability: 'read', handler: () => ({ ok: true }) })
  assert.equal(t.mode, 'read')
})

test('a connector degrades cleanly when a capability is missing', async () => {
  const readOnly = defineConnector({
    id: 'ro',
    kind: 'registry',
    provider: 'test',
    capabilities: ['read'],
    tools: [
      defineTool({ name: 'get_spec', kind: 'registry', capability: 'read', handler: () => ({ title: 'Spec' }) }),
      defineTool({ name: 'create_spec', kind: 'registry', capability: 'write-spec', mode: 'write', handler: () => ({ created: true }) }),
    ],
  })
  const registry = new ConnectorRegistry({ connectors: [readOnly] })
  assert.deepEqual(registry.tools('registry').map((t) => t.name), ['get_spec'])
  assert.equal(registry.hasCapability('registry', 'write-spec'), false)
  assert.equal(registry.hasCapability('registry', 'read'), true)
  await assert.rejects(() => readOnly.callTool('create_spec', {}), /lacks the "write-spec" capability/)
  assert.match(registry.explainMissingCapability('registry', 'write-spec'), /does not offer "write-spec"/)
  assert.match(registry.explainMissingCapability('harness', 'hand-off'), /No harness connection is configured/)
})

test('registry resolves a project-bound connector over the default and filters by allow list', () => {
  const mk = (id, projectId) => defineConnector({
    id,
    kind: 'registry',
    provider: 'test',
    capabilities: ['read', 'search'],
    tools: [
      defineTool({ name: 'get_spec', kind: 'registry', capability: 'read', handler: () => {} }),
      defineTool({ name: 'search', kind: 'registry', capability: 'search', handler: () => {} }),
    ],
  })
  const registry = new ConnectorRegistry({ connectors: [Object.assign(mk('default', null), { projectId: null }), Object.assign(mk('p1', 'p1'), { projectId: 'p1' })] })
  assert.equal(registry.resolve('registry').id, 'default')
  assert.equal(registry.resolve('registry', { projectId: 'p1' }).id, 'p1')
  assert.equal(registry.connectorForTool('search').id, 'default')
  assert.deepEqual(registry.tools('registry', { capabilities: ['search'] }).map((t) => t.name), ['search'])
  assert.deepEqual(registry.tools('registry', { allowed: ['get_spec'] }).map((t) => t.name), ['get_spec'])
  assert.equal(registry.resolve('harness'), null)
})

test('CodePlans registry connector exposes a curated toolset and never delete/archive/activate/ship', async () => {
  const calls = []
  const client = { async callTool(name, args) { calls.push({ name, args }); return { ok: true } } }
  const connector = createCodePlansRegistryConnector({ client, url: 'http://localhost:4123/api/mcp/voice/mcp' })
  assert.equal(connector.kind, 'registry')
  assert.equal(connector.provider, 'codeplans')
  for (const cap of ['read', 'review-decide', 'search', 'notifications']) assert.equal(connector.hasCapability(cap), true, cap)
  assert.equal(connector.hasCapability('write-spec'), false, 'writes are added in the write phase')
  const names = connector.tools.map((t) => t.name)
  for (const expected of ['get_my_work', 'get_review_queue', 'get_spec', 'diff_spec', 'search', 'decide_review', 'approve_spec', 'defer_review_item']) {
    assert.ok(names.includes(expected), expected)
  }
  for (const forbidden of ['delete_spec', 'archive_asset', 'activate_spec', 'ship_release', 'complete_plan']) {
    assert.equal(names.includes(forbidden), false, forbidden)
  }
  assert.equal(connector.tool('decide_review').mode, 'write')
  assert.equal(connector.tool('get_spec').mode, 'read')
  const res = await connector.callTool('get_spec', { id: 's1' })
  assert.deepEqual(res, { ok: true })
  assert.deepEqual(calls, [{ name: 'get_spec', args: { id: 's1' } }])
  await assert.rejects(() => connector.callTool('delete_spec', {}), /not in the codeplans registry toolset/)
})

test('write tools appear only with an author-scoped write client and never include destructive names', async () => {
  const voiceCalls = []
  const writeCalls = []
  const client = { async callTool(name, args) { voiceCalls.push({ name, args }); return { ok: true } } }
  const writeClient = { async callTool(name, args) { writeCalls.push({ name, args }); return { ok: true, id: 'new' } } }

  const reviewOnly = createCodePlansRegistryConnector({ client })
  assert.equal(reviewOnly.hasCapability('write-spec'), false)
  assert.equal(reviewOnly.tools.some((t) => t.mode === 'write' && t.name === 'create_spec'), false)
  await assert.rejects(() => reviewOnly.callTool('create_spec', {}), /not in the codeplans registry toolset/)

  const author = createCodePlansRegistryConnector({ client, writeClient, writeUrl: 'http://localhost:4123/api/mcp/mcp' })
  for (const cap of ['write-spec', 'write-plan', 'write-task', 'write-work-item', 'write-design-note']) assert.equal(author.hasCapability(cap), true, cap)
  const writeNames = author.tools.filter((t) => t.mode === 'write').map((t) => t.name)
  for (const w of ['create_spec', 'update_spec', 'create_code_plan', 'create_task', 'update_task_status', 'update_work_item_status', 'record_design_note']) assert.ok(writeNames.includes(w), w)
  for (const bad of ['delete_spec', 'archive_asset', 'activate_spec', 'complete_plan', 'ship_release', 'update_code_plan']) {
    assert.equal(author.tools.some((t) => t.name === bad), false, bad)
  }
  const res = await author.callTool('create_spec', { title: 'Auth v2' })
  assert.equal(res.id, 'new')
  assert.deepEqual(writeCalls, [{ name: 'create_spec', args: { title: 'Auth v2' } }])
  assert.equal(voiceCalls.length, 0, 'writes do not go through the voice endpoint')
  assert.match(author.status().detail, /writes via/)
})

test('codeplans registry tools carry input schemas so the model calls them with the right arguments', async () => {
  const client = { async callTool() { return { ok: true } } }
  const connector = createCodePlansRegistryConnector({ client })
  const tool = (name) => connector.tools.find((t) => t.name === name)
  // The live model guessed wrong without these: diff_spec takes { id }, list_comments takes { subjectType, subjectId }.
  assert.deepEqual(tool('diff_spec').inputSchema.required, ['id'])
  assert.deepEqual(tool('list_comments').inputSchema.required, ['subjectType', 'subjectId'])
  assert.deepEqual(tool('decide_review').inputSchema.properties.decision.enum, ['approved', 'changes_requested', 'commented'])
  assert.deepEqual(tool('decide_review').inputSchema.required, ['reviewId', 'decision', 'expectedVersion'])
  assert.deepEqual(tool('defer_review_item').inputSchema.required, ['reviewId'])
  assert.deepEqual(tool('get_spec_outline').inputSchema.required, ['id'])
  assert.equal(tool('get_review_queue').inputSchema.properties.section.enum.includes('look_again'), true)
  for (const name of ['get_my_work', 'get_review', 'get_spec', 'get_spec_section', 'get_code_plan', 'get_review_queue', 'add_comment', 'approve_spec', 'search', 'list_notifications']) {
    assert.equal(tool(name).inputSchema?.type, 'object', `${name} has an object schema`)
  }
})
