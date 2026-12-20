import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator } from '../src/orchestrator.mjs'
import { createCodePlansRegistryConnector } from '../../infrastructure/connectors/codeplans.mjs'
import { ConnectorRegistry } from '../../infrastructure/connectors/contracts.mjs'
import { loadRitualsFromDir } from '../../infrastructure/rituals.mjs'
import { CLOUD_CAPABILITIES } from '../../infrastructure/inference/cloud.mjs'
import { createSittingQueue } from '../../../tools/sitting-queue.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RITUALS = loadRitualsFromDir(path.resolve(HERE, '../../../rituals'))

function scriptedProvider() {
  const seen = []
  return { id: 'scripted', model: 'scripted-model', capabilities: CLOUD_CAPABILITIES, seen, async chatWithTools(req) { seen.push(req); return { content: 'ok', toolCalls: [], stopReason: 'end_turn' } } }
}

function makeOrchestrator() {
  const fake = createSittingQueue()
  const productCalls = []
  const client = {
    callTool: async (name, args = {}) => {
      if (name === 'create_product') {
        productCalls.push(args)
        return { id: 'p-new', name: args.name, slug: args.slug, description: args.description }
      }
      return fake.callTool(name, args)
    },
  }
  const connectors = new ConnectorRegistry({ connectors: [createCodePlansRegistryConnector({ client, writeClient: client })] })
  const provider = scriptedProvider()
  const o = new Orchestrator({ client, user: { name: 'Alex' }, inference: provider, connectors, tier: 'model-led', rituals: RITUALS })
  return { o, fake, provider, productCalls }
}

test('a review pass started from a product page is scoped to that product', async () => {
  const { o, provider } = makeOrchestrator()
  const res = await o.handle('Started: Review pass', { modality: 'card', direct: { type: 'start_ritual', ritualId: 'queue-walkthrough', start: true, product: 'Fieldkit' } })
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.state.ritual.id, 'queue-walkthrough')
  assert.equal(res.state.product.name, 'Fieldkit', 'the product crumb follows the product the pass was started from')
  const agenda = o.ctx.ritual.walk.agenda
  assert.ok(agenda.length > 0, 'the scoped sitting has items')
  assert.ok(agenda.every((it) => it.productName === 'Fieldkit'), `only Fieldkit items (got ${agenda.map((it) => it.productName).join(', ')})`)
  assert.equal(provider.seen.length, 0)
})

test('reviewing an item from another product switches the product crumb to that item\'s product', async () => {
  const { o } = makeOrchestrator()
  await o.handle('Start the queue walkthrough', { modality: 'text' })
  let res = await o.handle('Yes', { modality: 'text' })
  assert.equal(res.state.product.name, 'Tally')
  const agenda = o.ctx.ritual.walk.agenda
  const fieldkitIndex = agenda.findIndex((it) => it.productName === 'Fieldkit')
  assert.ok(fieldkitIndex > 0, 'the sitting has a Fieldkit item after some Tally ones')
  for (let i = 0; i < fieldkitIndex; i++) {
    await o.handle('Skip it', { modality: 'text' })
    res = await o.handle('Yes', { modality: 'text' })
  }
  assert.equal(res.state.focus.productName, 'Fieldkit')
  assert.equal(res.state.product.name, 'Fieldkit', 'the crumb switches to the item\'s product')
})

test('"New product" (Start a project) asks what you are building, proposes create_product, and creates it on yes', async () => {
  const { o, productCalls, provider } = makeOrchestrator()
  let res = await o.handle('Started: Start a project', { modality: 'card', direct: { type: 'start_ritual', ritualId: 'start-a-project' } })
  assert.equal(res.intent, 'start_ritual')
  assert.equal(res.state.ritual.id, 'start-a-project')
  assert.match(res.spoken, /Project setup\./)
  assert.match(res.spoken, /What are you building\?/)
  assert.equal(res.pending, false)
  // The long step prompt is the input placeholder, not a chip.
  assert.match(res.state.ritual.prompt, /What are you building\?/)
  assert.equal(res.suggestions.some((c) => c.length > 40), false, 'no chip over ~40 characters')
  assert.equal(res.suggestions.includes('next step'), true)

  res = await o.handle('Wonderworks Task Manager: a simple task manager for teams', { modality: 'text' })
  assert.equal(res.intent, 'describe_product')
  assert.equal(res.pending, true)
  assert.equal(o.ctx.pendingConfirmation.kind, 'write_proposal')
  assert.equal(o.ctx.pendingConfirmation.proposal.tool, 'create_product')
  assert.deepEqual(o.ctx.pendingConfirmation.proposal.args, { name: 'Wonderworks Task Manager', slug: 'wonderworks-task-manager', description: 'a simple task manager for teams' })
  assert.match(res.spoken, /I'd like to create the product "Wonderworks Task Manager" in the spec registry/)
  assert.equal(productCalls.length, 0, 'nothing written before yes')
  assert.equal(provider.seen.length, 0)

  res = await o.handle('Yes', { modality: 'text' })
  assert.equal(res.intent, 'confirm')
  assert.equal(productCalls.length, 1)
  assert.equal(res.state.product.name, 'Wonderworks Task Manager', 'the new product is the active product')
  assert.equal(res.state.ritual.id, 'start-a-project')
  assert.equal(res.state.ritual.stepIndex, 1, 'the ritual moves on to step 2')
  assert.match(res.spoken, /^Done\. Created the product "Wonderworks Task Manager" in the registry\./)
  assert.match(res.confirmationDone, /^Created the product "Wonderworks Task Manager" at \d{2}:\d{2}\.$/)
})

test('the registry connector exposes create_product as a gated write tool', () => {
  const fake = createSittingQueue()
  const connector = createCodePlansRegistryConnector({ client: fake, writeClient: fake })
  const tool = connector.tools.find((t) => t.name === 'create_product')
  assert.ok(tool, 'create_product is in the curated toolset')
  assert.equal(tool.mode, 'write')
  assert.equal(tool.capability, 'write-product')
  assert.equal(connector.hasCapability('write-product'), true)
  assert.deepEqual(tool.inputSchema.required, ['name'])
})
