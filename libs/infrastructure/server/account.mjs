/**
 * CodePlans account helpers: URL normalization, connection test and identity
 * resolution with distinct, actionable error states.
 *
 * Pure I/O (fetch via CodePlansClient); no HTTP server concerns.
 */

import { CodePlansClient } from '../mcp-client.mjs'

const MCP_PATH = '/api/mcp/voice/mcp'

/**
 * Normalize a user-entered CodePlans URL to { url, mcpUrl }.
 * Accepts a base URL (https://codeplans.example.com), a URL with a path
 * prefix, or the MCP endpoint itself.
 */
export function normalizeAccountUrl(input) {
  const raw = String(input || '').trim()
  if (!raw) {
    return { ok: false, code: 'invalid_url', message: 'Enter your CodePlans URL (for example https://codeplans.example.com).' }
  }
  let parsed
  try {
    parsed = new URL(raw.includes('://') ? raw : `https://${raw}`)
  } catch {
    return { ok: false, code: 'invalid_url', message: `"${raw}" is not a valid URL. Use something like https://codeplans.example.com.` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'invalid_url', message: 'The CodePlans URL must start with http:// or https://.' }
  }
  let pathname = parsed.pathname.replace(/\/+$/, '')
  let mcpPath
  let webPath
  const LEGACY_MCP_PATH = '/api/mcp/mcp'
  if (pathname.endsWith(MCP_PATH)) {
    webPath = pathname.slice(0, -MCP_PATH.length)
    mcpPath = pathname
  } else if (pathname.endsWith(LEGACY_MCP_PATH)) {
    // An older full-endpoint URL is upgraded to the voice toolset endpoint.
    webPath = pathname.slice(0, -LEGACY_MCP_PATH.length)
    mcpPath = `${webPath}${MCP_PATH}`
  } else {
    webPath = pathname
    mcpPath = `${pathname}${MCP_PATH}`
  }
  const webUrl = `${parsed.origin}${webPath}`.replace(/\/$/, '')
  const mcpUrl = `${parsed.origin}${mcpPath}`
  return { ok: true, url: webUrl, mcpUrl }
}

/** Map an error thrown by CodePlansClient to a distinct, actionable code. */
export function classifyConnectionError(err) {
  const message = String(err?.message || err || 'Unknown error')
  const code = err?.rpcCode
  if (code === 401 || code === 403 || /refused the API key/i.test(message)) {
    return {
      code: 'invalid_key',
      message: 'CodePlans refused this API key. Check the key in CodePlans under Settings → API Keys, and that it has not been revoked.',
    }
  }
  if (err?.name === 'AbortError' || /timed out/i.test(message)) {
    return { code: 'timeout', message: 'The CodePlans server did not respond in time. Check the URL and that the server is reachable.' }
  }
  if (/certificate|self[- ]signed|\bTLS\b|\bSSL\b/i.test(message)) {
    return { code: 'tls', message: 'The TLS certificate for this CodePlans URL could not be verified. Check the URL and certificate.' }
  }
  if (/could not reach/i.test(message) || /ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|EAI_AGAIN/i.test(message)) {
    return { code: 'unreachable', message: 'Could not reach the CodePlans server. Check the URL, your network connection, and that the server is running.' }
  }
  if (code === 404 || /HTTP 404|not found|unexpected mcp response|no json-rpc message/i.test(message)) {
    return {
      code: 'wrong_url',
      message: 'That URL did not answer as a CodePlans MCP endpoint. Use the base URL of your CodePlans instance (it is normalized to /api/mcp/voice/mcp).',
    }
  }
  return { code: 'error', message: `CodePlans connection failed: ${message}` }
}

/**
 * Test a CodePlans account without saving it.
 * @returns {{ok: true, identity: {name, email, org}, url, mcpUrl} | {ok: false, error: {code, message}}}
 */
export async function testAccountConnection({ url, apiKey, name = '', email = '', fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const norm = normalizeAccountUrl(url)
  if (!norm.ok) return { ok: false, error: norm }
  const key = String(apiKey || '').trim()
  if (!key) return { ok: false, error: { code: 'missing_key', message: 'Enter a CodePlans API key (cpk_…).' } }
  if (!key.startsWith('cpk_')) {
    return { ok: false, error: { code: 'invalid_key_format', message: 'CodePlans API keys start with cpk_. Paste the full key from Settings → API Keys.' } }
  }
  const client = new CodePlansClient({ url: norm.mcpUrl, apiKey: key, fetchImpl, timeoutMs })
  try {
    await client.listTools()
  } catch (err) {
    return { ok: false, error: classifyConnectionError(err) }
  }

  // Identity is best-effort: prefer what CodePlans reports for the key, then the
  // optional display fields the user supplied.
  const identity = { name: name || '', email: email || '', org: null }
  try {
    const work = await client.callTool('get_my_work', {})
    const who = work?.user || work?.viewer || work?.me || null
    if (who && typeof who === 'object') {
      if (who.name) identity.name = who.name
      if (who.email) identity.email = who.email
      if (typeof who.organization === 'string') identity.org = who.organization
      else if (who.organization?.name) identity.org = who.organization.name
      else if (who.org?.name) identity.org = who.org.name
    }
  } catch {
    /* identity is best-effort */
  }
  return {
    ok: true,
    url: norm.url,
    mcpUrl: norm.mcpUrl,
    identity: {
      name: identity.name || 'CodePlans user',
      email: identity.email || null,
      org: identity.org || null,
    },
  }
}
