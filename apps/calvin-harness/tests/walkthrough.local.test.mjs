/**
 * Queue walkthrough e2e against the real local CodePlans instance (:4123).
 *
 * Skipped when the instance (or the walkthrough keys) is not reachable. Reads
 * as Alex through the voice endpoint; the only write is one deferral that the
 * test undoes by removing its row from the local SQLite database.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { CodePlansClient } from '../../../libs/infrastructure/mcp-client.mjs'
import { createCodePlansRegistryConnector } from '../../../libs/infrastructure/connectors/codeplans.mjs'
import { ConnectorRegistry } from '../../../libs/infrastructure/connectors/contracts.mjs'
import { loadRitualsFromDir } from '../../../libs/infrastructure/rituals.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'
import { AGENDA_SECTIONS, sectionCountLabel, sectionLabelFor } from '../../../libs/domain/src/walkthrough.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(__dirname, '..', '..', '..')
const MCP_URL = process.env.CODEPLANS_MCP_URL || 'http://localhost:4123/api/mcp/voice/mcp'
const KEYS_FILE = process.env.CODEPLANS_KEYS_FILE || path.resolve(REPO, 'codeplans-local', 'local-api-keys.json')
const DB_FILE = process.env.CODEPLANS_LOCAL_DB || path.resolve(REPO, 'codeplans-local', 'data', 'codeplans.db')
const RITUALS = loadRitualsFromDir(path.resolve(REPO, 'rituals'))

async function localReady() {
  if (!existsSync(KEYS_FILE) || !existsSync(DB_FILE)) return false
  try {
    const res = await fetch(MCP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    return res.status === 401 || res.ok
  } catch {
    return false
  }
}

const ready = await localReady()
const skip = ready ? false : `local CodePlans not reachable at ${MCP_URL} (or keys file / database missing)`

function alexClient() {
  const keys = JSON.parse(readFileSync(KEYS_FILE, 'utf8'))
  const entry = Object.entries(keys).find(([label]) => label.includes('Alex'))
  if (!entry) throw new Error('No Alex key in the local keys file')
  const [, value] = entry
  return { client: new CodePlansClient({ url: MCP_URL, apiKey: value.key }), userId: value.userId, user: { name: 'Alex Chen', email: value.email, userId: value.userId } }
}

/** Stub provider: the walkthrough turns below are deterministic, so the model is never called. */
const stubProvider = { id: 'stub', model: 'stub', async chatWithTools() { return { content: '', toolCalls: [] } } }

test('walkthrough on the local instance: brief counts, blocker, deferred wording, S8 no decision, S1 diff, one deferral undone', { skip }, async () => {
  const { client, userId, user } = alexClient()
  const connectors = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client })] })
  const o = new Orchestrator({ client, user, inference: stubProvider, connectors, tier: 'model-led', rituals: RITUALS })

  // Simulate the previous sitting's checkedAt: just before S6 changed (so S6 is
  // "changed since your last sitting" and comes back from its until-changed deferral).
  const work = await client.callTool('get_my_work', {})
  const s6Row = (work.needsYou || []).find((n) => n.title === 'Audit log retention')
  assert.ok(s6Row?.changedAt, 'the instance marks Audit log retention as changed')
  o.ctx.walkthroughCheckedAt = new Date(Date.parse(s6Row.changedAt) - 1).toISOString()

  // What the instance says right now (so the assertions follow the seeded data).
  const summary = await client.callTool('get_review_queue', {})
  const rowsBySection = {}
  for (const s of summary.sections.filter((x) => x.count > 0)) {
    rowsBySection[s.section] = (await client.callTool('get_review_queue', { section: s.section, limit: 25 })).items || []
  }
  const passTotal = (summary.suggestedPass || []).reduce((n, p) => n + p.count, 0)
  assert.ok(passTotal > 0 && passTotal <= 12, 'the instance suggests one sitting (up to 12 items)')

  // 1. Opening brief.
  let res = await o.handle('Start the queue walkthrough', { modality: 'text' })
  assert.equal(res.intent, 'start_ritual')
  const spoken = res.spoken
  assert.equal(o.ctx.ritual.walk.agenda.length, passTotal, 'the sitting is the suggestedPass, not the whole queue')
  if (summary.total > passTotal) {
    assert.match(spoken, new RegExp(`What's waiting for review has ${summary.total} items; this sitting covers the top ${passTotal}:`))
  } else {
    assert.match(spoken, new RegExp(`What's waiting for review has ${summary.total} items`))
  }
  // Counts per label for the sitting (from the agenda): a blocking item the
  // user cannot decide counts as "waiting on your comment", never "needs your decision".
  const agendaCounts = {}
  const labelKeys = []
  for (const it of o.ctx.ritual.walk.agenda) {
    const k = sectionLabelFor(it)
    if (!(k in agendaCounts)) labelKeys.push(k)
    agendaCounts[k] = (agendaCounts[k] || 0) + 1
  }
  const countParts = labelKeys.map((k) => `${agendaCounts[k]} ${k === 'needs your decision' && agendaCounts[k] > 1 ? 'need your decision' : k}`)
  assert.ok(spoken.includes(countParts.join(', ')), `brief lists the sitting counts: ${countParts.join(', ')}`)
  // The blocker (P1) is named; a blocking item Alex can only comment on is
  // called out separately and said up front.
  assert.match(spoken, /Needs your decision: .*"Usage metering pipeline"/, 'names the plan that needs a decision')
  const undecidable = o.ctx.ritual.walk.agenda.filter((it) => it.section === 'blocking' && !(it.canDecide || it.canRatify))
  if (undecidable.length) {
    assert.match(spoken, /Waiting on your comment \(you can comment on (?:this one|these) but not approve\): /, 'says up front which blockers Alex cannot approve')
    assert.ok(undecidable.every((it) => !new RegExp(`Needs your decision: [^.]*"${it.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(spoken)), 'a blocker Alex cannot decide is never listed under "Needs your decision"')
  }
  // summary.deferred counts what is STILL deferred (S7), not what came back.
  assert.equal(summary.deferred.total, 1, 'seeded instance has one item still deferred (S7)')
  assert.match(spoken, /1 item is still deferred and hidden from this sitting( \(one needs your decision\))?\./, 'reports still-deferred, not "back"')
  assert.ok(!/deferred item is back|deferred items are back/i.test(spoken), 'never says still-deferred items are back')
  // S6 came back from its "until changed" deferral.
  assert.match(spoken, /Back after a deferral: "Audit log retention"\./, 'names S6 as back after a deferral')
  // S8 cannot be decided: wherever it is named it is marked no decision.
  assert.match(spoken, /"Engineering metrics dashboard" \(optional, no decision\)|Engineering metrics dashboard[^\n]*no decision/, 'S8 is marked no decision')
  assert.equal((rowsBySection.optional || []).find((r) => r.title === 'Engineering metrics dashboard')?.canDecide, false)
  // Suggested order + start offer.
  assert.match(spoken, /Suggested order: 1\. /)
  assert.match(spoken, /Start with ".+"\?$/)
  assert.equal(res.offers[0]?.intent, 'walkthrough_next')

  // 2. Walk (read-only: "skip" records nothing) to the Usage-based billing spec (S1).
  const agenda = o.ctx.ritual.walk.agenda
  const s1Index = agenda.findIndex((it) => it.title === 'Usage-based billing')
  assert.ok(s1Index >= 0, 'S1 is in the sitting')
  res = await o.handle('Yes', { modality: 'text' })
  let guard = 0
  while (o.ctx.ritual.walk.agenda[o.ctx.ritual.walk.cursor]?.subjectId !== agenda[s1Index].subjectId && guard++ < 15) {
    assert.equal(res.offers[0]?.intent, 'walkthrough_next', 'momentum: the next item is offered')
    await o.handle('Skip it', { modality: 'text' })
    res = await o.handle('Yes', { modality: 'text' })
  }
  assert.ok(res.spoken.includes('Usage-based billing'), 'S1 is open')
  assert.match(res.spoken, /Since version 1 \(v1 → v2\) changed: Proration, Rollout\./, 'S1 diff shows Proration and Rollout only')
  assert.ok(res.toolCalls.some((c) => c.name === 'diff_spec' && c.ok), 'the item brief used diff_spec')
  assert.ok(!res.toolCalls.some((c) => c.name === 'get_spec'), 'never reads the whole body')

  // 3. One deferral, read back and confirmed, then undone from the local database.
  const s1ReviewId = agenda[s1Index].reviewId
  res = await o.handle('Defer it', { modality: 'text' })
  assert.equal(res.intent, 'defer_item')
  assert.match(res.spoken, /Confirm: defer "Usage-based billing" until it changes\./)
  res = await o.handle('Yes', { modality: 'text' })
  assert.equal(res.intent, 'confirm')
  assert.match(res.spoken, /^Deferred\. "Usage-based billing" is out of your queue until it changes\./)
  const afterDefer = await client.callTool('get_review_queue', { section: 'look_again', limit: 25 })
  assert.ok(!(afterDefer.items || []).some((r) => r.reviewId === s1ReviewId), 'S1 leaves the queue while deferred')
  // Undo: remove the deferral row the test just created.
  const db = new Database(DB_FILE)
  try {
    db.prepare('DELETE FROM review_deferrals WHERE user_id = ? AND review_id = ?').run(userId, s1ReviewId)
  } finally {
    db.close()
  }
  const restored = await client.callTool('get_review_queue', { section: 'look_again', limit: 25 })
  assert.ok((restored.items || []).some((r) => r.reviewId === s1ReviewId), 'S1 is back in the queue after the undo')
})
