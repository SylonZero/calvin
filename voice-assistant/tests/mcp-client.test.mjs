import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseMcpResponseBody, unwrapToolResult, CodePlansClient, McpError } from '../src/mcp-client.mjs'

test('parseMcpResponseBody parses plain JSON', () => {
  const msg = parseMcpResponseBody('application/json', '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}')
  assert.deepEqual(msg.result, { ok: true })
})

test('parseMcpResponseBody parses SSE data frames', () => {
  const body = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n'
  const msg = parseMcpResponseBody('text/event-stream', body)
  assert.deepEqual(msg.result, { tools: [] })
})

test('unwrapToolResult parses JSON text content', () => {
  const rpc = { result: { content: [{ type: 'text', text: '{"id":"p1","name":"Product"}' }] } }
  assert.deepEqual(unwrapToolResult(rpc, 'list_products'), { id: 'p1', name: 'Product' })
})

test('unwrapToolResult keeps non-JSON text', () => {
  const rpc = { result: { content: [{ type: 'text', text: 'Recorded' }] } }
  assert.equal(unwrapToolResult(rpc, 'decide_review'), 'Recorded')
})

test('unwrapToolResult throws McpError on tool errors', () => {
  const rpc = { result: { isError: true, content: [{ type: 'text', text: 'Invalid arguments' }] } }
  assert.throws(() => unwrapToolResult(rpc, 'get_spec'), (err) => err instanceof McpError && err.isToolError && err.tool === 'get_spec')
})

test('unwrapToolResult throws McpError on JSON-RPC errors', () => {
  const rpc = { error: { code: -32602, message: 'Invalid params' } }
  assert.throws(() => unwrapToolResult(rpc, 'x'), (err) => err instanceof McpError && err.rpcCode === -32602)
})

test('CodePlansClient sends bearer key and parses SSE tool response', async () => {
  let seen
  const fakeFetch = async (url, init) => {
    seen = { url, init }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      text: async () => 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"[1,2,3]"}]}}\n\n',
    }
  }
  const client = new CodePlansClient({ url: 'http://example.test/api/mcp/mcp', apiKey: 'cpk_test', fetchImpl: fakeFetch })
  const data = await client.callTool('list_products', {})
  assert.deepEqual(data, [1, 2, 3])
  assert.equal(seen.init.headers.Authorization, 'Bearer cpk_test')
  const sent = JSON.parse(seen.init.body)
  assert.equal(sent.method, 'tools/call')
  assert.equal(sent.params.name, 'list_products')
})

test('CodePlansClient reports refused keys clearly', async () => {
  const fakeFetch = async () => ({ ok: false, status: 401, headers: new Headers({}), text: async () => 'Unauthorized' })
  const client = new CodePlansClient({ url: 'http://example.test/api/mcp/mcp', apiKey: 'cpk_bad', fetchImpl: fakeFetch })
  await assert.rejects(() => client.callTool('list_products', {}), /refused the API key/)
})
