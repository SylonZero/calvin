/**
 * Spec registries — where Calvin keeps specs, plans and decisions.
 *
 * CodePlans is the one registry that works today. GitHub folder, local folder
 * and Notion are shown in the UI as coming soon; there is no flow behind them.
 *
 * Where the next adapter goes: implement a registry connector (the curated
 * read/write toolset over a spec registry) under libs/infrastructure/connectors/,
 * add its entry here with status 'available', and let normalizeRegistry accept
 * its id. No adapter interface work exists beyond the CodePlans connector yet.
 */

export const SPEC_REGISTRIES = Object.freeze([
  { id: 'codeplans', name: 'CodePlans', status: 'available', description: 'Specs, plans, reviews and decisions, with history.' },
  { id: 'github-folder', name: 'GitHub folder', status: 'soon', description: 'Specs as Markdown in a repo folder.' },
  { id: 'local-folder', name: 'Local folder', status: 'soon', description: 'Specs as Markdown on this machine.' },
  { id: 'notion', name: 'Notion', status: 'soon', description: 'Specs as Notion pages.' },
])

export const DEFAULT_REGISTRY = 'codeplans'

/** Only CodePlans is selectable today; anything else falls back to it. */
export function normalizeRegistry(value) {
  const id = String(value || '').trim()
  return SPEC_REGISTRIES.some((r) => r.id === id && r.status === 'available') ? id : DEFAULT_REGISTRY
}

/** The registry list handed to the UI (copies, safe to serialise). */
export function registryOptions() {
  return SPEC_REGISTRIES.map((r) => ({ ...r }))
}
