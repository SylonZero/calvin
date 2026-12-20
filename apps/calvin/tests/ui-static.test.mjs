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


test('review item 1: no generic fallback card, structured cards only, no intent ids or user name in card chrome', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  assert.equal(/case 'generic'/.test(js), false, 'no generic card renderer')
  assert.equal(/defaultCard/.test(js), false, 'no defaultCard in the UI')
  assert.match(js, /case 'digest'/)
  assert.match(js, /case 'review_item'/)
  assert.match(js, /case 'plan'/)
  assert.match(js, /No generic card: unknown card types render nothing/)
  assert.match(js, /function friendlyKind\(label\)/)
  // No intent ids in card chrome.
  assert.equal(/INTENT_TITLES/.test(js), false)
})

test('review item 2: the review pass stage carries the header, item segments and short action chips', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  assert.match(js, /Review pass · Item \$\{cursor \+ 1\} of \$\{Math\.max\(total, 1\)\}/)
  assert.match(js, /Review pass · Complete · \$\{handled\} of \$\{total\} handled/)
  assert.match(js, /about \$\{min\} min left/)
  for (const state of ['Now', 'Waiting', 'Approved', 'Tomorrow', 'Skipped', 'Changes asked', 'Commented']) {
    assert.ok(js.includes(`'${state}'`), `segment state ${state} rendered`)
  }
  assert.match(js, /add\('Approve it'\)/)
  assert.match(js, /add\('What changed exactly\?'\)/)
  assert.match(js, /add\('Do it tomorrow'\)/)
  assert.match(js, /add\('Next one'\)/)
  assert.equal(/Defer it until tomorrow|sitting/i.test(js), false, 'no sentence chips or "sitting"')
})

test('review item 3: the Speaking label only shows while audio is actually playing', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  assert.match(js, /const audioOn = S\.speakOn && S\.voiceConnected && !reduceMotion/)
  assert.match(js, /if \(!audioOn \|\| !words\.length\)/)
  // speakingTurnId is set before the gate only to be cleared; the timer runs after the gate.
  assert.match(js, /S\.speakingTurnId = null\n    settleVoice\(\)\n    renderThread\(\)\n    return/)
})

test('review item 4: friendly lens labels, friendly ritual roles and pluralised steps', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  assert.match(js, /developer: 'A beginner'/)
  assert.match(js, /code_owner: 'Engineering manager'/)
  assert.match(js, /eng_manager: 'Engineering manager'/)
  assert.equal(/code_owner: 'Code owner'|developer: 'Developer'/.test(js), false)
  assert.match(js, /step\$\{r\.steps === 1 \? '' : 's'\}/)
})

test('review item 5: no "harness" in user-facing UI strings', () => {
  const settings = read('libs/ui/public/settings.js')
  const all = Object.values(UI_FILES).join('\n') + settings
  for (const text of [UI_FILES['libs/ui/public/factory.js'], settings]) {
    assert.equal(/Hand off to the harness|review what the harness did|Coding harness|a coding harness/i.test(text), false, 'no harness in user-facing copy')
  }
  assert.match(UI_FILES['libs/ui/public/factory.js'], /Start the what-claude-code-built ritual/)
})

test('review item 8: the model chip uses friendly labels and says Model off · keyword mode', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  assert.match(js, /Model off · keyword mode/)
  assert.match(js, /Gemma 4 12B/)
  assert.match(js, /Kimi K3\.1 Pro/)
  assert.match(js, /function friendlyModel\(id\)/)
})

test('review item 9: first run keeps the in-conversation setup card (registry, then Pick a product); no auto wizard modal', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  const settings = read('libs/ui/public/settings.js')
  assert.equal(/maybeAutoWizard\(\)/.test(js), false, 'the first run does not call maybeAutoWizard')
  assert.match(settings, /async maybeAutoWizard\(\) \{\n      return false/)
  // Setup order: connect the spec registry first, then Pick a product.
  assert.match(js, /<b>Choose where your specs live<\/b>/)
  assert.match(js, /<b>Pick a product<\/b>/)
  assert.ok(js.indexOf('<b>Choose where your specs live</b>') < js.indexOf('<b>Pick a product</b>'), 'the registry comes before Pick a product')
  assert.match(js, /data-act="pickProduct" data-v="\$\{esc\(p\.name\)\}"/)
  assert.match(js, /data-act="ritual" data-v="start-a-project">New product<\/button>/)
  assert.match(js, /id="setupFolder-\$\{esc\(p\.id\)\}"/)
  assert.match(js, /id="setupKey"/)
  assert.match(js, /data-act="setupConnect"/)
  assert.equal(js.includes('id="setupProjectName"'), false, 'no local project naming step')
  assert.equal(js.includes('id="setupRepoPath"'), false)
})

test('round 2 fix 1: a paused review pass shows one slim line above the active ritual header and the home Paused row', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  assert.match(js, /const pausedWalk = \(\) => S\.state\?\.pausedWalkthrough \|\| null/)
  // Slim line above the active ritual header: "Review pass paused · item 4 of 12 · Resume".
  assert.match(js, /const where = `item \$\{Number\(pw\.cursor\) \+ 1\} of \$\{Number\(pw\.total\) \|\| 1\}`\n    out\.push\(\{ kind: 'walk', title: 'Review pass', line: `Review pass paused · \$\{where\}`, row: `Resume review pass · \$\{where\}`, resume: 'Resume review pass' \}\)/)
  assert.match(js, /<div class="paused-line" role="status"><span>\$\{esc\(paused\[0\]\.line\)\}<\/span><button class="btn ghost" data-act="sugg" data-v="\$\{esc\(paused\[0\]\.resume\)\}">Resume<\/button><\/div>/)
  // Two paused: "2 paused · Resume ▾".
  assert.match(js, /<span>\$\{paused\.length\} paused<\/span><button class="btn ghost" data-act="pausedMenu"/)
  // Home: the Paused list with a Resume button per row.
  assert.match(js, /<section class="home-paused" aria-label="Paused"><span class="eyebrow">Paused<\/span><ul>\$\{paused\.map\(\(it\) => `<li><span class="t">\$\{esc\(it\.row\)\}<\/span><button class="btn" data-act="sugg" data-v="\$\{esc\(it\.resume\)\}">Resume<\/button><\/li>`\)/)
  assert.match(js, /row: `Resume review pass · \$\{where\}`/)
  assert.match(js, /row: `Resume \$\{pr\.title\} · \$\{where\}`/)
  // No duplicate Resume rows in the left rail.
  assert.equal(/<span class="k">Review pass paused<\/span>/.test(js), false)
  // Resuming is offered as a chip only.
  assert.match(js, /if \(pausedWalk\(\) && !walkActive\(\)\) add\('Resume review pass'\)/)
  // The DRAFT card renders its structured items (goal, in scope, out of scope, done when) and the card's own actions.
  assert.match(js, /class="draft-items"/)
  assert.match(js, /const actions = Array\.isArray\(card\.actions\) && card\.actions\.length \? card\.actions : \['Yes', 'Cancel'\]/)
  assert.match(js, /actions\.map\(actionBtn\)\.join\(''\)/)
})

test('round 2 fix 2: Approve and Request changes are hidden when the user cannot decide the item', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  // Chips.
  assert.match(js, /const canDecide = item \? item\.canDecide !== false : true/)
  assert.match(js, /if \(!running && canDecide\) add\('Approve it'\)/)
  // Keyboard: A and R only when the user can decide.
  assert.match(js, /const map = canDecide \? \{ a: 'approve', r: 'changes', c: 'comment', d: 'defer', s: 'skip' \} : \{ c: 'comment', d: 'defer', s: 'skip' \}/)
  // The card buttons and the notice.
  assert.match(js, /You can comment on this one but not approve it\./)
  assert.match(js, /const label = row\.sectionLabel \|\| \(canDecide \? 'Needs your decision' : 'Waiting on your comment'\)/)
})

test('round 2 fix 4: cost per reply names the model and the cost; the top chip shows the session total', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  assert.match(js, /costUsd: Number\.isFinite\(Number\(inf\?\.costUsd\)\) \? Number\(inf\.costUsd\) : null/)
  assert.match(js, /const cost = t\.model \? \(t\.costUsd != null \? formatCost\(t\.costUsd\) : 'free'\) : ''/)
  assert.match(js, /const meta = t\.model \? `\$\{esc\(friendlyModel\(t\.model\)\)\}\$\{where \? ` · \$\{esc\(where\)\}` : ''\}\$\{cost \? ` · \$\{esc\(cost\)\}` : ''\}` : ''/)
  assert.match(js, /const spent = sessionCost\(\)/)
  // One cost format everywhere: <$0.001, 3 decimals under $0.10, 2 above; hidden until the first priced reply.
  assert.match(js, /function formatCost\(usd\) \{\n  const n = Number\(usd\)\n  if \(!Number\.isFinite\(n\) \|\| n <= 0\) return 'free'\n  if \(n < 0\.001\) return '<\$0\.001'\n  if \(n < 0\.1\) return `\$\$\{n\.toFixed\(3\)\}`\n  return `\$\$\{n\.toFixed\(2\)\}`/)
  assert.match(js, /const spentText = spent > 0 \? formatCost\(spent\) : ''/)
  assert.match(js, /\$\{spentText \? `<span class="cost">\$\{esc\(spentText\)\}<\/span>` : ''\}/)
  assert.match(js, /This session: \$\{turns\} repl\$\{turns === 1 \? 'y' : 'ies'\}\$\{spentText \? ` · \$\{esc\(spentText\)\}` : ''\}/)
})

test('round 3: one confirmation said once, finished cards, kind in the segment strip, breadcrumb once', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  // The thread shows the short reply; the voice reads the full spoken form.
  assert.match(js, /const spoken = result\.spoken \?\? result\.speech \?\? result\.reply \?\? ''/)
  assert.match(js, /const display = result\.reply && result\.reply !== result\.detail \? result\.reply : spoken/)
  assert.match(js, /t: 'calvin',\n    say: display,/)
  // A new DRAFT card supersedes the previous proposal (the old one reads "Not written").
  assert.match(js, /if \(pendingTurn && result\.pending && result\.card && result\.intent !== 'confirm' && result\.intent !== 'cancel'\) \{\n    pendingTurn\.gateStatus = 'declined'/)
  // A confirmed draft's DONE card says what happened, not the confirm paragraph.
  assert.match(js, /pendingTurn\.gateStatus === 'done' && result\.confirmationDone && pendingTurn\.card/)
  assert.match(js, /pendingTurn\.card = \{ \.\.\.pendingTurn\.card, body: result\.confirmationDone, done: true, \.\.\.\(items \? \{ items \} : \{\}\) \}/)
  assert.match(js, /it\.label === 'Coding session' && \/starts on yes\/i\.test\(String\(it\.value \|\| ''\)\) \? \{ \.\.\.it, value: 'Claude Code · started' \}/)
  // During a review pass the item card shows the inline DRAFT gate; no second DRAFT in the thread.
  assert.match(js, /const inlineGateShown = Boolean\(S\.state\?\.pendingConfirmation && S\.state\?\.ritual\?\.id === 'queue-walkthrough'/)
  assert.match(js, /if \(pending && inlineGateShown\) return ''/)
  // Segment titles carry the kind: "(spec)" / "(plan)".
  assert.match(js, /const kind = it\?\.subjectType === 'code_plan' \? 'plan' : it\?\.subjectType === 'spec' \? 'spec' : ''/)
  assert.match(js, /return `\$\{it\?\.title \|\| ''\}\$\{kind \? ` \(\$\{kind\}\)` : ''\}`/)
  // Breadcrumb: "Calvin / <Product> / <Item>" — the product comes from the
  // registry item on screen; a local project is never a level.
  assert.match(js, /const product = activeProductName\(\)/)
  assert.equal(js.includes('showProduct'), false, 'no project/product dedupe: there is no project crumb')
})

test('round 4: Run buttons are direct actions, every ritual header has Exit, breadcrumbs are clickable buttons', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  // Run buttons call the ritual path directly (data-act="ritual"), never chat text.
  assert.equal((js.match(/data-act="ritual" data-v="\$\{esc\(r\.id\)\}" aria-label="Run \$\{esc\(r\.title\)\}">Run<\/button>/g) || []).length, 2, 'Run buttons in the ritual list and the learned-rituals list')
  assert.equal(js.includes('Start the ${esc(r.title)} ritual'), false, 'no "Start the X ritual" chat text from Run buttons')
  assert.match(js, /data-act="ritual" data-v="queue-walkthrough" style="margin-top:4px">Start a pass<\/button>/)
  // Direct actions: ACT.ritual / ACT.exitRitual / ACT.home, sent with a `direct` body field.
  assert.match(js, /ritual: \(id, el\) => \{\n    const r = \(S\.cfg\?\.rituals \|\| \[\]\)\.find\(\(x\) => x\.id === id\)\n    const title = r\?\.title \|\| id\n    const product = el\?\.dataset\?\.product \|\| null/)
  assert.match(js, /direct: \{ type: 'start_ritual', ritualId: id, \.\.\.\(id === 'queue-walkthrough' \? \{ start: true \} : \{\}\), \.\.\.\(product \? \{ product \} : \{\}\) \},/)
  assert.match(js, /exitRitual: \(\) => \{\n    const title = S\.state\?\.ritual\?\.title \|\| \(pausedWalk\(\) \? 'Review pass' : null\)\n    return sendTurn\(title \? `Exit: \$\{title\}` : 'Exit', \{ modality: 'card', via: 'click', direct: \{ type: 'exit_ritual' \} \}\)/)
  assert.match(js, /home: \(\) => \{\n    if \(S\.state\?\.ritual\) return ACT\.exitRitual\(\)/)
  assert.match(js, /const rid = ritualStartForChip\(v\)\n    if \(rid\) return ACT\.ritual\(rid, el\)/, 'a ritual chip starts the ritual directly')
  assert.match(js, /stream: true, \.\.\.\(direct \? \{ direct \} : \{\}\) \}\)/, 'the turn request carries the direct action')
  // Exit button on every ritual header (review pass, running ritual, completed ritual).
  assert.match(js, /<b>\$\{esc\(passHeader\(\{ \.\.\.w, completed \}\)\)\}<\/b><button class="btn ghost exit" data-act="exitRitual" aria-label="Exit the review pass">Exit<\/button>/)
  assert.equal((js.match(/<button class="btn ghost exit" data-act="exitRitual" aria-label="Exit \$\{esc\(ritual\.title\)\}">Exit<\/button>/g) || []).length, 2, 'Exit on the running and completed ritual headers')
  // Esc with nothing pending exits the active ritual.
  assert.match(js, /if \(!S\.state\?\.pendingConfirmation && S\.state\?\.ritual\) \{\n      e\.preventDefault\(\)\n      ACT\.exitRitual\(\)/)
  // Home shows the Paused list with a Resume button per row.
  assert.match(js, /<section class="home-paused" aria-label="Paused">/)
  assert.match(js, /row: `Resume review pass · \$\{where\}`/)
  // Clickable breadcrumbs: Calvin → home, product → product page (+ switcher), item → the item.
  assert.match(js, /<button class="brand" data-act="home" aria-label="Calvin — home"><span class="bdot/)
  assert.match(js, /<button class="prod crumb-product" data-act="product" data-v="\$\{esc\(product\)\}" aria-label="Open the \$\{esc\(product\)\} page">/)
  assert.match(js, /<button class="sw" data-act="productMenu" aria-label="Switch product"/)
  assert.match(js, /<button class="crumb-item" data-act="sugg" data-v="Tell me about \$\{esc\(focus\)\}" aria-label="Open \$\{esc\(focus\)\}">/)
})

test('round 5 (A): Home is a real screen — digest card, Paused list, three start buttons, More rituals; no thread, no stacked banners', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  assert.match(js, /function renderHome\(\) \{[\s\S]*?<div class="home-in">\s*\$\{digest\}/)
  // Only the digest card, the Paused list, three start buttons and More rituals (+ products).
  assert.match(js, /<section class="home-paused" aria-label="Paused"><span class="eyebrow">Paused<\/span><ul>/)
  assert.match(js, /<button class="btn solid" data-act="ritual" data-v="queue-walkthrough">Review pass<\/button>\n        <button class="btn" data-act="ritual" data-v="plan-a-feature">Build a feature<\/button>\n        <button class="btn" data-act="ritual" data-v="morning-triage">Morning check-in<\/button>\n        <button class="link more-rituals" data-act="palette">More rituals<\/button>/)
  // Going home clears the centre: the thread and chips are hidden; Home renders in the stage.
  assert.match(js, /el\.hidden = !onConversation\(\)\n  if \(el\.hidden\) \{\n    el\.innerHTML = ''\n    return\n  \}\n  el\.innerHTML = `<div class="thread-in">/)
  assert.match(js, /if \(onHome\(\)\) return renderHome\(\)/)
  assert.match(js, /if \(onProduct\(\)\) return renderProduct\(\)/)
  assert.match(js, /S\.digestCard = res\.greetingCard \|\| null/)
  assert.match(js, /S\.view = 'home'/)
  // Chips max ~40 characters; a long step prompt is the input placeholder.
  assert.match(js, /const CHIP_MAX = 40/)
  assert.match(js, /const chips = suggList\(\)\.filter\(\(s\) => String\(s\)\.length <= CHIP_MAX\)/)
  assert.match(js, /inp\.placeholder = prompt && String\(prompt\)\.length > CHIP_MAX \?/)
  // At most one slim line above the active ritual's header; two paused → "2 paused · Resume ▾".
  assert.match(js, /<div class="paused-line" role="status"><span>\$\{esc\(paused\[0\]\.line\)\}<\/span>/)
  assert.match(js, /<span>\$\{paused\.length\} paused<\/span><button class="btn ghost" data-act="pausedMenu"/)
  // No paused banners on home and no duplicate Resume rows in the left rail.
  assert.equal(/<span class="k">Review pass paused<\/span>/.test(js), false)
})

test('round 5 (B): Product is the only level — breadcrumb, setup order, product page', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  // Breadcrumb is Calvin / <Product> / <Item>: the product comes from the registry item on screen.
  assert.match(js, /const activeProductName = \(\) => S\.state\?\.focus\?\.productName \|\| S\.state\?\.product\?\.name \|\| null/)
  assert.match(js, /const product = activeProductName\(\)/)
  assert.equal(/Switch project|data-v="context" aria-label="Switch project"/.test(js), false, 'no project crumb')
  assert.equal(/<dt>Project<\/dt>/.test(js), false, 'no Project row in the In focus panel')
  // Setup: registry first, then Pick a product (registry products + New product + optional folder).
  assert.ok(js.indexOf('<b>Choose where your specs live</b>') < js.indexOf('<b>Pick a product</b>'))
  assert.match(js, /data-act="pickProduct" data-v="\$\{esc\(p\.name\)\}"/)
  assert.match(js, /data-act="ritual" data-v="start-a-project">New product<\/button>/)
  assert.match(js, /id="setupFolder-\$\{esc\(p\.id\)\}"/)
  assert.match(js, /await startSession\(\{ keepSetup: true \}\)/)
  // Product page: home filtered to that product, its items, 5 recent specs/plans, scoped buttons.
  assert.match(js, /function renderProduct\(\) \{/)
  assert.match(js, /<button class="btn solid" data-act="ritual" data-v="queue-walkthrough" data-product="\$\{esc\(name\)\}">Review pass<\/button>\n        <button class="btn" data-act="ritual" data-v="plan-a-feature" data-product="\$\{esc\(name\)\}">Build a feature<\/button>/)
  assert.match(js, /const rows = queueRows\(\)\.filter\(\(r\) => String\(r\.product \|\| ''\)\.toLowerCase\(\) === String\(name \|\| ''\)\.toLowerCase\(\)\)/)
  assert.match(js, /<span class="eyebrow">Recent specs<\/span>/)
  assert.match(js, /<span class="eyebrow">Recent code plans<\/span>/)
  // The product crumb opens the product page; a switcher lists the other products.
  assert.match(js, /<button class="prod crumb-product" data-act="product" data-v="\$\{esc\(product\)\}" aria-label="Open the \$\{esc\(product\)\} page">/)
  assert.match(js, /<button class="sw" data-act="productMenu" aria-label="Switch product"/)
  assert.match(js, /const otherProducts = \(S\.products \|\| \[\]\)\.map\(\(p\) => p\.name\)\.filter\(\(n\) => n && n !== product\)/)
  // A ritual started from a product page carries the product.
  assert.match(js, /const product = el\?\.dataset\?\.product \|\| null/)
})

test('round 5 (C): one Now panel, no tabs; hidden on home; Next at most two rituals; Memory/History via ⌘K and Settings; Offers hidden by default', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  const settings = read('libs/ui/public/settings.js')
  // No tabs anywhere: the side panel is the Now panel or the overlay drawer.
  assert.equal(/role="tablist"|function tab\(k, l/.test(js), false, 'no tabs in the right pane')
  assert.match(js, /const nowMode = !drawer && onConversation\(\) && ritualActive\(\)/)
  assert.match(js, /el\.classList\.toggle\('hidden', !drawer && !nowMode\)/)
  assert.match(js, /<span class="eyebrow">Working on<\/span><dl class="kvl"><dt>Ritual<\/dt><dd>\$\{esc\(`\$\{ritual\.title\} · step \$\{step\} of \$\{total\}`\)\}<\/dd><dt>Item<\/dt><dd>\$\{esc\(item \|\| '—'\)\}<\/dd><dt>Product<\/dt><dd>\$\{esc\(product \|\| '—'\)\}<\/dd><\/dl>/)
  assert.match(js, /<span class="eyebrow">Look at this as<\/span><div class="chips">/)
  assert.match(js, /<span class="eyebrow">Next<\/span>/)
  // Next: at most two suggested rituals that fit what is on screen.
  assert.match(js, /function nextRituals\(\) \{[\s\S]*?if \(r\.id === 'queue-walkthrough' && !r\.completed\) return pick\(\['plan-a-feature', 'record-a-design-note'\]\)\n  if \(r\.id === 'plan-a-feature'\) return r\.completed \? pick\(\['review-what-the-harness-did'\]\) : pick\(\['hand-off-to-harness'\]\)\n  if \(r\.id === 'hand-off-to-harness' && r\.completed\) return pick\(\['review-what-the-harness-did'\]\)\n  return \[\]/)
  assert.match(js, /const next = nextRituals\(\)\.slice\(0, 2\)/)
  // The full ritual list lives on Home ("More rituals") and in ⌘K only.
  assert.equal(/<span class="eyebrow">Start a ritual<\/span>/.test(js), false, 'no full ritual list in the right pane')
  assert.match(js, /<button class="link more-rituals" data-act="palette">More rituals<\/button>/)
  assert.match(js, /function paletteItems\(\) \{[\s\S]*?for \(const r of S\.cfg\?\.rituals \|\| \[\]\) items\.push\(\{ kind: 'ritual'/)
  assert.match(js, /items\.push\(\{ kind: 'memory', label: 'Memory'/)
  assert.match(js, /items\.push\(\{ kind: 'history', label: 'History'/)
  // Memory and History reachable from Settings too.
  assert.match(settings, /id="openHistoryPanel">Open history<\/button>/)
  assert.match(settings, /ctx\.openPanel\?\.\('history'\)/)
  // Offers: hidden by default — no bell, no left-rail switch unless the experimental toggle is on.
  assert.match(js, /const offersEnabled = \(\) => S\.cfg\?\.foreman\?\.enabled === true/)
  assert.match(js, /\$\{offersEnabled\(\) \? `<button class="tbtn" data-act="openPanel" data-v="offers" aria-label="Offers, \$\{nOff\} open">/)
  assert.match(js, /\$\{offersEnabled\(\) \? `<div class="dfoot"><span>Offers \$\{S\.offersOpen \? 'on' : 'off'\}<\/span>/)
  assert.match(js, /S\.offersOpen = S\.cfg\?\.foreman\?\.enabled === true/)
  assert.match(settings, /<h3>Offers \(experimental\)<\/h3>/)
  assert.match(settings, /<strong>Offers \(experimental\)<\/strong>/)
  assert.match(settings, /const f = ctx\.settings\?\.foreman \|\| \{ enabled: false, morningTriageAt: '08:30' \}/)
})
