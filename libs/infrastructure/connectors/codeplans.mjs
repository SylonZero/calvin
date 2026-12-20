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
  { name: 'create_product', capability: 'write-product', title: 'Create a product' },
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
 * JSON schemas for the curated CodePlans tools. The model-led tier shows these
 * to the model, so argument names and enums must match the CodePlans MCP
 * server (e.g. diff_spec takes { id }, list_comments takes { subjectType,
 * subjectId }, decide_review takes decision: approved | changes_requested |
 * commented with reviewId and expectedVersion).
 */
export const CODEPLANS_TOOL_SCHEMAS = {
  list_products: { type: 'object', properties: {} },
  get_product: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
  get_asset: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  get_my_work: { type: 'object', properties: { productId: { type: 'string' }, since: { type: 'string', description: 'ISO timestamp: mark rows new or changed since it.' } } },
  get_review_queue: {
    type: 'object',
    properties: {
      productId: { type: 'string' },
      section: { type: 'string', enum: ['blocking', 'look_again', 'catch_up', 'requested', 'unrequested', 'optional'] },
      lens: { type: 'string', enum: ['developer', 'code_owner', 'architect', 'eng_manager'] },
      subjectType: { type: 'string', enum: ['spec', 'code_plan'] },
      limit: { type: 'integer' },
      cursor: { type: 'string' },
    },
  },
  get_review: { type: 'object', properties: { subjectType: { type: 'string', enum: ['spec', 'code_plan'] }, subjectId: { type: 'string' } }, required: ['subjectType', 'subjectId'] },
  get_spec: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  get_spec_outline: { type: 'object', properties: { id: { type: 'string' }, version: { type: 'integer' } }, required: ['id'] },
  get_spec_section: { type: 'object', properties: { id: { type: 'string' }, slug: { type: 'string' }, version: { type: 'integer' } }, required: ['id', 'slug'] },
  diff_spec: { type: 'object', properties: { id: { type: 'string' }, fromVersion: { type: 'integer' }, toVersion: { type: 'integer' } }, required: ['id'] },
  get_code_plan: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  list_comments: { type: 'object', properties: { subjectType: { type: 'string', enum: ['spec', 'code_plan', 'work_item', 'release', 'asset'] }, subjectId: { type: 'string' } }, required: ['subjectType', 'subjectId'] },
  search: { type: 'object', properties: { query: { type: 'string' }, types: { type: 'array', items: { type: 'string' } }, productId: { type: 'string' }, limit: { type: 'integer' } }, required: ['query'] },
  list_notifications: { type: 'object', properties: { limit: { type: 'integer' }, since: { type: 'string' } } },
  add_comment: {
    type: 'object',
    properties: {
      subjectType: { type: 'string', enum: ['spec', 'code_plan', 'work_item', 'release', 'asset'] },
      subjectId: { type: 'string' },
      body: { type: 'string' },
      parentId: { type: 'string' },
      kind: { type: 'string', enum: ['comment', 'question', 'suggestion'] },
      mentionEmails: { type: 'array', items: { type: 'string' } },
      channel: { type: 'string', description: 'How the comment was given: voice, chat, cli or ide.' },
    },
    required: ['subjectType', 'subjectId', 'body'],
  },
  resolve_comment: { type: 'object', properties: { id: { type: 'string' }, resolved: { type: 'boolean' } }, required: ['id'] },
  decide_review: {
    type: 'object',
    properties: {
      reviewId: { type: 'string' },
      decision: { type: 'string', enum: ['approved', 'changes_requested', 'commented'] },
      expectedVersion: { type: 'integer' },
      note: { type: 'string' },
      channel: { type: 'string', description: 'How the decision was given: voice, chat, cli or ide.' },
    },
    required: ['reviewId', 'decision', 'expectedVersion'],
  },
  approve_spec: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { specId: { type: 'string' }, expectedVersion: { type: 'integer' }, note: { type: 'string' } }, required: ['specId', 'expectedVersion'] } }, activate: { type: 'boolean' }, channel: { type: 'string' } }, required: ['items'] },
  defer_review_item: { type: 'object', properties: { reviewId: { type: 'string' }, until: { type: 'string', description: 'ISO date or timestamp, in the future.' }, untilChanged: { type: 'boolean', description: 'Come back when the subject content changes.' } }, required: ['reviewId'] },
  mark_notifications_done: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'] },
  snooze_notifications: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } }, until: { type: 'string' } }, required: ['ids', 'until'] },
  create_product: { type: 'object', properties: { name: { type: 'string' }, slug: { type: 'string' }, description: { type: 'string' } }, required: ['name'] },
  create_spec: { type: 'object', properties: { productId: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' }, specType: { type: 'string' } }, required: ['productId', 'title', 'body', 'specType'] },
  update_spec: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' }, specType: { type: 'string' }, area: { type: 'string' }, status: { type: 'string', enum: ['draft', 'in_review', 'active', 'archived'] }, expectedVersion: { type: 'integer' }, changeSummary: { type: 'string' } }, required: ['id'] },
  create_code_plan: { type: 'object', properties: { productId: { type: 'string' }, title: { type: 'string' }, type: { type: 'string', enum: ['refactor', 'feature', 'improvement', 'bugfix'] }, description: { type: 'string' }, targetAssetIds: { type: 'array', items: { type: 'string' } }, ownerEmail: { type: 'string' } }, required: ['productId', 'title', 'type'] },
  create_task: { type: 'object', properties: { codePlanId: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, assetId: { type: 'string' }, assigneeEmail: { type: 'string' }, priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] } }, required: ['codePlanId', 'title'] },
  update_task_status: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['not_started', 'in_progress', 'done'] } }, required: ['id', 'status'] },
  update_work_item_status: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['open', 'planned', 'in_progress', 'resolved', 'wont_do'] } }, required: ['id', 'status'] },
  record_design_note: { type: 'object', properties: { assetId: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' }, codePlanId: { type: 'string' } }, required: ['assetId', 'title'] },
}

/**
 * Build the CodePlans registry connector around a CodePlansClient.
 * `projectId` optionally binds the connector to one project record.
 */
export function createCodePlansRegistryConnector({ client, writeClient = null, id = 'codeplans', projectId = null, url = null, writeUrl = null, capabilities = null } = {}) {
  if (!client || typeof client.callTool !== 'function') throw new Error('CodePlans registry connector needs a client')
  const tools = []
  const declare = (name, mode, capability, description) =>
    tools.push(defineTool({ name, kind: 'registry', capability, mode, description, inputSchema: CODEPLANS_TOOL_SCHEMAS[name] || null, handler: (args) => client.callTool(name, args) }))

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
          inputSchema: CODEPLANS_TOOL_SCHEMAS[w.name] || null,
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
    ...(writeClient ? ['write-product', 'write-spec', 'write-plan', 'write-task', 'write-work-item', 'write-design-note'] : []),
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
