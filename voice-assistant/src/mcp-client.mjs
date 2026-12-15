/**
 * CodePlans MCP client — a thin JSON-RPC wrapper over the CodePlans streamable-HTTP
 * MCP endpoint. Uses the signed-in user's API key (Bearer cpk_...) so every tool
 * call carries the human's identity and permissions.
 */

export class McpError extends Error {
  constructor(message, { tool, rpcCode, isToolError } = {}) {
    super(message)
    this.name = 'McpError'
    this.tool = tool
    this.rpcCode = rpcCode
    this.isToolError = Boolean(isToolError)
  }
}

/** Parse a streamable-HTTP MCP response: either plain JSON or SSE `event: message` frames. */
export function parseMcpResponseBody(contentType, bodyText) {
  const ct = (contentType || '').toLowerCase()
  if (ct.includes('text/event-stream')) {
    const frames = bodyText.split(/\r?\n\r?\n/)
    const messages = []
    for (const frame of frames) {
      const dataLines = frame
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
      if (dataLines.length) {
        try {
          messages.push(JSON.parse(dataLines.join('\n')))
        } catch {
          /* ignore malformed frame */
        }
      }
    }
    const withResult = messages.find((m) => m && ('result' in m || 'error' in m))
    if (withResult) return withResult
    throw new McpError('No JSON-RPC message found in SSE response')
  }
  try {
    return JSON.parse(bodyText)
  } catch {
    throw new McpError(`Unexpected MCP response (not JSON): ${bodyText.slice(0, 200)}`)
  }
}

/** Unwrap a JSON-RPC tools/call result into plain data. */
export function unwrapToolResult(rpcMessage, toolName) {
  if (!rpcMessage) throw new McpError('Empty MCP response', { tool: toolName })
  if (rpcMessage.error) {
    throw new McpError(rpcMessage.error.message || 'MCP error', {
      tool: toolName,
      rpcCode: rpcMessage.error.code,
    })
  }
  const result = rpcMessage.result
  if (!result) throw new McpError('MCP response had no result', { tool: toolName })
  const texts = (result.content || [])
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
  const text = texts.join('\n')
  let data = text
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  } else if (result.structuredContent !== undefined) {
    data = result.structuredContent
  } else {
    data = null
  }
  if (result.isError) {
    const msg = typeof data === 'string' ? data : JSON.stringify(data)
    throw new McpError(msg || 'Tool returned an error', { tool: toolName, isToolError: true })
  }
  return data
}

export class CodePlansClient {
  #nextId = 0

  constructor({ url, apiKey, fetchImpl = fetch, timeoutMs = 20000 } = {}) {
    if (!url) throw new Error('CodePlansClient requires url')
    if (!apiKey) throw new Error('CodePlansClient requires apiKey')
    this.url = url
    this.apiKey = apiKey
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
  }

  /** Low-level JSON-RPC call. Returns the parsed JSON-RPC message. */
  async rpc(method, params = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let res
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.#nextId, method, params }),
        signal: controller.signal,
      })
    } catch (err) {
      if (err?.name === 'AbortError') throw new McpError(`MCP request timed out after ${this.timeoutMs}ms`)
      throw new McpError(`Could not reach CodePlans: ${err?.message || err}`)
    } finally {
      clearTimeout(timer)
    }
    const bodyText = await res.text()
    if (res.status === 401 || res.status === 403) {
      throw new McpError(`CodePlans refused the API key (HTTP ${res.status})`, { rpcCode: res.status })
    }
    if (!res.ok) {
      throw new McpError(`CodePlans MCP returned HTTP ${res.status}: ${bodyText.slice(0, 200)}`, {
        rpcCode: res.status,
      })
    }
    return parseMcpResponseBody(res.headers.get('content-type'), bodyText)
  }

  /** Call an MCP tool and return its unwrapped data. */
  async callTool(name, args = {}) {
    const msg = await this.rpc('tools/call', { name, arguments: args })
    return unwrapToolResult(msg, name)
  }

  async listTools() {
    const msg = await this.rpc('tools/list', {})
    if (msg?.error) throw new McpError(msg.error.message || 'MCP error')
    return msg?.result?.tools || []
  }
}
