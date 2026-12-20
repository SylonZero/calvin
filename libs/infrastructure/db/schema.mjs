/**
 * Calvin's own SQLite schema (Drizzle ORM, better-sqlite3 driver).
 *
 * The database lives in the app's user-data folder and is owned by the
 * orchestrator process. Secrets never go here: connector_configs holds a
 * keychain reference (e.g. "secret:codeplans.apiKey"), never the value.
 */
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core'

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  repoPath: text('repo_path').notNull(),
  registryConnectorId: text('registry_connector_id'),
  registryProductId: text('registry_product_id'),
  codeHostConnectorId: text('code_host_connector_id'),
  codeHostRepo: text('code_host_repo'),
  active: integer('active', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const harnessSessions = sqliteTable('harness_sessions', {
  id: text('id').primaryKey(),
  projectId: text('project_id'),
  harness: text('harness').notNull(),
  sessionId: text('session_id').notNull(),
  cwd: text('cwd'),
  status: text('status').notNull().default('idle'),
  startedAt: text('started_at').notNull(),
  lastSeenAt: text('last_seen_at'),
  summary: text('summary'),
})

export const connectorConfigs = sqliteTable('connector_configs', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(), // registry | code_host | harness
  provider: text('provider').notNull(), // codeplans | github | claude-code
  projectId: text('project_id'),
  configJson: text('config_json').notNull().default('{}'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const ritualRuns = sqliteTable('ritual_runs', {
  id: text('id').primaryKey(),
  projectId: text('project_id'),
  ritualId: text('ritual_id').notNull(),
  title: text('title').notNull(),
  stepIndex: integer('step_index').notNull().default(0),
  status: text('status').notNull().default('running'), // running | completed | stopped
  startedAt: text('started_at').notNull(),
  completedAt: text('completed_at'),
  modalityLast: text('modality_last'),
})

// Temporal facts Calvin remembers (Graphiti-style: never deleted, closed by
// validTo + supersededBy). scope 'user' is global; 'project' is per projectId.
export const memories = sqliteTable('memories', {
  id: text('id').primaryKey(),
  scope: text('scope').notNull(), // user | project
  projectId: text('project_id'),
  text: text('text').notNull(),
  sourceKind: text('source_kind').notNull().default('turn'), // turn | ritual | decision
  sourceRef: text('source_ref'),
  validFrom: text('valid_from').notNull(),
  validTo: text('valid_to'),
  supersededBy: text('superseded_by'),
  createdAt: text('created_at').notNull(),
})

/**
 * Foreman events: what the proactive foreman has noticed (handed-off harness
 * sessions to watch, finished harness sessions, blocking reviews, scheduled
 * rituals), so a restart never fires the same event twice. `status` is one of
 * watching | queued | offered | accepted | declined | snoozed | done.
 */
export const foremanEvents = sqliteTable('foreman_events', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  ref: text('ref').notNull(),
  status: text('status').notNull().default('queued'),
  firedAt: text('fired_at'),
  snoozedUntil: text('snoozed_until'),
  payloadJson: text('payload_json').notNull().default('{}'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const decisions = sqliteTable('decisions', {
  id: text('id').primaryKey(),
  projectId: text('project_id'),
  kind: text('kind').notNull(), // review_decision | registry_write | harness_handoff | design_note | ...
  summary: text('summary').notNull(),
  targetRef: text('target_ref'),
  modality: text('modality').notNull(), // voice | text | card
  confirmedAt: text('confirmed_at').notNull(),
  readback: text('readback'),
})
