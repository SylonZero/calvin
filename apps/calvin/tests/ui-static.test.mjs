import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const UI_FILES = {
  'apps/calvin/public/index.html': read('apps/calvin/public/index.html'),
  'libs/ui/public/factory.js': read('libs/ui/public/factory.js'),
  'libs/ui/public/factory.css': read('libs/ui/public/factory.css'),
}

test('the shipped UI loads the v3 factory shell and keeps settings + voice clients', () => {
  const html = UI_FILES['apps/calvin/public/index.html']
  const js = UI_FILES['libs/ui/public/factory.js']
  assert.match(html, /href="\/factory\.css"/)
  assert.match(html, /src="\/factory\.js"/)
  assert.match(html, /href="\/styles\.css"/, 'settings modal + wizard styles stay available')
  assert.match(js, /from '\/voice-client\.js'/)
  assert.match(js, /from '\/settings\.js'/)
  assert.match(html, /id="desk"/)
  assert.match(html, /id="thread"/)
  assert.match(html, /id="side"/)
})

test('the shipped UI contains no demo-story bar and no mockup data', () => {
  const forbidden = [
    [/demo story/i, 'demo-story toolbar'],
    [/calvin-mockup/i, 'mockup file reference'],
    [/\bLedgerly\b/i, 'mock product'],
    [/\bPriya\b/, 'mock person'],
    [/\bSam\b/, 'mock person'],
    [/\bbeat\b/i, 'story beat'],
    [/Invoice CSV export/i, 'mock feature'],
    [/Fix invoice PDF totals/i, 'mock session'],
    [/Billing Ledger/i, 'mock spec'],
    [/Auth sessions/i, 'mock spec'],
    [/Onboarding emails/i, 'mock spec'],
    [/7 pm\s*[–-]\s*8 am/i, 'fake quiet hours'],
  ]
  for (const [file, text] of Object.entries(UI_FILES)) {
    for (const [re, why] of forbidden) {
      assert.equal(re.test(text), false, `${file} must not contain ${why} (${re})`)
    }
  }
  // No prototype toolbar markup in the page.
  const html = UI_FILES['apps/calvin/public/index.html']
  assert.equal(/class="[^"]*\bproto\b/.test(html), false, 'no demo-story toolbar in the page')
  assert.equal(/data-act="beat"/.test(html + UI_FILES['libs/ui/public/factory.js']), false)
})

test('the v3 UI speaks the plain factory language, not CodePlans queue terms', () => {
  const text = Object.values(UI_FILES).join('\n')
  assert.equal(/\bMy Work\b/.test(text), false)
  assert.equal(/\breview queue\b/i.test(text), false)
  assert.equal(/\btop of the queue\b/i.test(text), false)
  // Memory provenance reads "Learned <date> · from <source>" with a lowercase "from".
  assert.match(text, /Learned \$\{formatDay\(fact\.validFrom\)\} · from \$\{memorySource\(fact\)\}/)
  assert.match(text, /a conversation/)
})
