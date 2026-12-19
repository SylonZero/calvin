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

/**
 * Curated registry write tools (create/update only — never delete, archive,
 * activate, complete or ship). They live on /api/mcp/mcp behind a key with the
 * CodePlans `author` scope and are added only when a write client is provided.
 */
export const CODEPLANS_WRITE_TOOLS = [
  { name: 'create_spec', capability: 'write-spec', title: 'Create a spec (draft)' },
  { name: 'update_spec', capability: 'write-spec', title: 'Update a spec' },
  { name: 'create_code_plan', capability: 'write-plan', title: 'Create a code plan (draft)' },
  { name: 'create_task', capability: 'write-task', title: 'Add a task to a code plan' },
  // Author keys may close out their own work: mark a task done and resolve a work item
  // (CodePlans v0.7.18). Completing a plan or graduating an item still needs a write key.
  { name: 'update_task_status', capability: 'write-task', title: 'Mark a task done' },
  { name: 'update_work_item_status', capability: 'write-work-item', title: 'Resolve a work item' },
  { name: 'record_design_note', capability: 'write-design-note', title: 'Record a design note on an asset' },
]

const NOTIFICATION_TOOLS = new Set(['list_notifications', 'mark_notifications_done', 'snooze_notifications'])

/**
 * Build the CodePlans registry connector around a CodePlansClient.
 * `projectId` optionally binds the connector to one project record.
 */
export function createCodePlansRegistryConnector({ client, writeClient = null, id = 'codeplans', projectId = null, url = null, writeUrl = null, capabilities = null } = {}) {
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

  if (writeClient && typeof writeClient.callTool === 'function') {
    for (const w of CODEPLANS_WRITE_TOOLS) {
      tools.push(
        defineTool({
          name: w.name,
          kind: 'registry',
          capability: w.capability,
          mode: 'write',
          title: w.title,
          description: `CodePlans ${w.name} (read-back + explicit yes)`,
          handler: (args) => writeClient.callTool(w.name, args),
        }),
      )
    }
  }

  const caps = capabilities || [
    'read',
    'review-decide',
    'search',
    'notifications',
    ...(writeClient ? ['write-spec', 'write-plan', 'write-task', 'write-work-item', 'write-design-note'] : []),
  ]
  const connector = defineConnector({
    id,
    kind: 'registry',
    provider: 'codeplans',
    capabilities: caps,
    tools,
    callTool: (name, args) => {
      const write = CODEPLANS_WRITE_TOOLS.find((w) => w.name === name)
      if (write) {
        if (!writeClient) throw new Error(`CodePlans registry connector lacks the "${write.capability}" capability for "${name}" — connect with an author-scoped write key`)
        return writeClient.callTool(name, args)
      }
      return client.callTool(name, args)
    },
    status: () => ({
      ok: true,
      detail: `CodePlans voice endpoint${url ? ` at ${url}` : ''}${writeClient ? ` · writes via ${writeUrl || 'write endpoint'}` : ' · review-only key (no writes)'}`,
      capabilities: [...connector.capabilities],
    }),
  })
  return Object.assign(connector, { projectId, url, writeUrl, writeClient })
}
