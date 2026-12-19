/**
 * CodePlans registry connector — the first code-spec-registry connector.
 *
 * Wraps the existing CodePlans MCP client (libs/infrastructure/mcp-client.mjs)
 * behind the connector contract with a curated toolset over the voice endpoint.
 * Reads and review decisions use the review-only voice endpoint
 * (/api/mcp/voice/mcp). Write tools for specs, plans, tasks and design notes
 * are added in the write phase (plan 8) over /api/mcp/mcp with an author-scoped
 * key; the engine's gate applies to every write.
 */
import { defineConnector, defineTool } from './contracts.mjs'

export const CODEPLANS_READ_TOOLS = [
  'list_products',
  'get_product',
  'get_asset',
  'get_my_work',
  'get_review_queue',
  'get_review',
  'get_spec',
  'get_spec_outline',
  'get_spec_section',
  'diff_spec',
  'get_code_plan',
  'list_comments',
  'search',
  'list_notifications',
]

export const CODEPLANS_REVIEW_TOOLS = [
  'add_comment',
  'resolve_comment',
  'decide_review',
  'approve_spec',
  'defer_review_item',
  'mark_notifications_done',
  'snooze_notifications',
]

const NOTIFICATION_TOOLS = new Set(['list_notifications', 'mark_notifications_done', 'snooze_notifications'])

/**
 * Build the CodePlans registry connector around a CodePlansClient.
 * `projectId` optionally binds the connector to one project record.
 */
export function createCodePlansRegistryConnector({ client, id = 'codeplans', projectId = null, url = null, capabilities = null } = {}) {
  if (!client || typeof client.callTool !== 'function') throw new Error('CodePlans registry connector needs a client')
  const tools = []
  const declare = (name, mode, capability, description) =>
    tools.push(defineTool({ name, kind: 'registry', capability, mode, description, handler: (args) => client.callTool(name, args) }))

  for (const name of CODEPLANS_READ_TOOLS) {
    const capability = NOTIFICATION_TOOLS.has(name) ? 'notifications' : name === 'search' ? 'search' : 'read'
    declare(name, 'read', capability, `CodePlans ${name}`)
  }
  for (const name of CODEPLANS_REVIEW_TOOLS) {
    const capability = NOTIFICATION_TOOLS.has(name) ? 'notifications' : 'review-decide'
    declare(name, 'write', capability, `CodePlans ${name} (read-back + explicit yes)`)
  }

  const caps = capabilities || ['read', 'review-decide', 'search', 'notifications']
  const connector = defineConnector({
    id,
    kind: 'registry',
    provider: 'codeplans',
    capabilities: caps,
    tools,
    callTool: (name, args) => client.callTool(name, args),
    status: () => ({ ok: true, detail: `CodePlans voice endpoint${url ? ` at ${url}` : ''}`, capabilities: [...connector.capabilities] }),
  })
  return Object.assign(connector, { projectId, url })
}
