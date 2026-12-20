/**
 * Connector model: kinds, capabilities and curated toolsets.
 *
 * A connector is Calvin's adapter to one outside system. Each kind has a small
 * contract and a declared set of capabilities, so Calvin degrades cleanly when
 * a connector lacks one. Every connector exposes a *curated* toolset — never a
 * server's full tool list — and every tool is declared read or write. Write
 * tools never execute from a model turn; the engine turns them into proposals
 * behind the read-back and explicit-yes gate.
 */

export const CONNECTOR_KINDS = ['registry', 'code_host', 'harness']

export const CAPABILITIES = {
  registry: ['read', 'review-decide', 'search', 'notifications', 'write-product', 'write-spec', 'write-plan', 'write-task', 'write-work-item', 'write-design-note'],
  code_host: ['read', 'read-diff'],
  harness: ['observe', 'hand-off'],
}

/** Tool names that must never exist in any curated toolset. */
export const FORBIDDEN_TOOL_PATTERNS = [
  /(^|[._-])(delete|remove|archive|activate|complete|ship|merge|supersede|purge|destroy)([._-]|$)/i,
  /skip[-_]?permission|dangerously|bypass/i,
  /(^|[._-])(shell|exec|eval|raw)([._-]|$)/i,
]

export function isForbiddenToolName(name) {
  const n = String(name || '')
  return FORBIDDEN_TOOL_PATTERNS.some((re) => re.test(n))
}

/**
 * Declare a curated tool. Throws on a malformed or forbidden declaration so a
 * bad connector fails at construction, not at call time.
 */
export function defineTool({ name, description = '', kind, capability, mode = 'read', inputSchema = null, handler }) {
  if (!name || typeof name !== 'string') throw new Error('connector tool needs a name')
  if (!CONNECTOR_KINDS.includes(kind)) throw new Error(`unknown connector kind: ${kind}`)
  if (!CAPABILITIES[kind].includes(capability)) throw new Error(`unknown capability "${capability}" for kind "${kind}"`)
  if (!['read', 'write'].includes(mode)) throw new Error(`tool "${name}" must be read or write`)
  if (isForbiddenToolName(name)) throw new Error(`forbidden tool name: "${name}"`)
  if (mode === 'write' && !capability.startsWith('write-') && !['review-decide', 'notifications', 'hand-off'].includes(capability)) {
    throw new Error(`write tool "${name}" needs a write capability`)
  }
  if (typeof handler !== 'function') throw new Error(`tool "${name}" needs a handler`)
  return Object.freeze({ name, description, kind, capability, mode, inputSchema, handler })
}

/**
 * Define a connector: { id, kind, provider, capabilities, tools, callTool?, status? }.
 * Capabilities are checked against the kind; tools must be curated definitions.
 */
export function defineConnector({ id, kind, provider, capabilities = [], tools = [], callTool = null, status = null }) {
  if (!CONNECTOR_KINDS.includes(kind)) throw new Error(`unknown connector kind: ${kind}`)
  const capSet = new Set()
  for (const c of capabilities) {
    if (!CAPABILITIES[kind].includes(c)) throw new Error(`unknown capability "${c}" for kind "${kind}"`)
    capSet.add(c)
  }
  const byName = new Map()
  for (const tool of tools) {
    if (!tool || !tool.name) throw new Error('connector tool needs a name')
    if (isForbiddenToolName(tool.name)) throw new Error(`forbidden tool name: "${tool.name}"`)
    if (byName.has(tool.name)) throw new Error(`duplicate tool: "${tool.name}"`)
    byName.set(tool.name, tool)
  }
  const connector = {
    id,
    kind,
    provider,
    capabilities: capSet,
    tools: Object.freeze(tools),
    hasCapability: (c) => capSet.has(c),
    tool: (name) => byName.get(name) || null,
    /** Tools this connector can offer given the caller's capability filter. */
    availableTools: ({ capabilities: wanted = null } = {}) =>
      tools.filter((t) => capSet.has(t.capability) && (!wanted || wanted.includes(t.capability))),
    async callTool(name, args = {}) {
      const tool = byName.get(name)
      if (!tool) throw new Error(`"${name}" is not in the ${provider} ${kind} toolset`)
      if (!capSet.has(tool.capability)) throw new Error(`${provider} ${kind} connector lacks the "${tool.capability}" capability for "${name}"`)
      if (callTool) return callTool(name, args, tool)
      return tool.handler(args)
    },
    status: status || (() => ({ ok: true, detail: `${provider} ${kind} connected`, capabilities: [...capSet] })),
  }
  return connector
}

/**
 * The connector registry: resolves the configured connector per kind and
 * project, filters toolsets by capability, and reports plain-language
 * degradation when a capability is missing.
 */
export class ConnectorRegistry {
  constructor({ connectors = [] } = {}) {
    this.connectors = []
    for (const c of connectors) this.register(c)
  }

  register(connector) {
    if (!connector || !connector.id) throw new Error('connector needs an id')
    this.connectors = this.connectors.filter((c) => c.id !== connector.id)
    this.connectors.push(connector)
    return connector
  }

  /** Resolve the connector for a kind (prefer one bound to the project, else the default). */
  resolve(kind, { projectId = null } = {}) {
    const ofKind = this.connectors.filter((c) => c.kind === kind)
    if (projectId) {
      const bound = ofKind.find((c) => c.projectId === projectId)
      if (bound) return bound
    }
    return ofKind.find((c) => !c.projectId) || ofKind[0] || null
  }

  forKind(kind) {
    return this.connectors.filter((c) => c.kind === kind)
  }

  hasCapability(kind, capability, opts = {}) {
    const c = this.resolve(kind, opts)
    return Boolean(c && c.hasCapability(capability))
  }

  /** Curated tools for a kind, filtered by capability and an optional allow list. */
  tools(kind, { projectId = null, capabilities = null, allowed = null } = {}) {
    const c = this.resolve(kind, { projectId })
    if (!c) return []
    return c.availableTools({ capabilities }).filter((t) => !allowed || allowed.includes(t.name))
  }

  /** Find the connector that owns a tool name (optionally for a kind). */
  connectorForTool(name, { kind = null, projectId = null } = {}) {
    const kinds = kind ? [kind] : CONNECTOR_KINDS
    for (const k of kinds) {
      const c = this.resolve(k, { projectId })
      if (c && c.tool(name)) return c
    }
    return null
  }

  /** Plain-language explanation when a capability is missing. */
  explainMissingCapability(kind, capability, { projectId = null } = {}) {
    const c = this.resolve(kind, { projectId })
    const label = kind === 'registry' ? 'registry connection' : `${kind} connection`
    if (!c) return `No ${label} is configured yet.`
    return `Your ${label} (${c.provider}) does not offer "${capability}" yet — connect one that does, or ask me to draft it in the chat.`
  }
}
