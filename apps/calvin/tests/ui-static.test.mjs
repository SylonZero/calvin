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

test('review item 9: first run keeps the in-conversation setup card (project step + connect inputs); no auto wizard modal', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  const settings = read('libs/ui/public/settings.js')
  assert.equal(/maybeAutoWizard\(\)/.test(js), false, 'the first run does not call maybeAutoWizard')
  assert.match(settings, /async maybeAutoWizard\(\) \{\n      return false/)
  assert.match(js, /id="setupProjectName"/)
  assert.match(js, /id="setupRepoPath"/)
  assert.match(js, /id="setupKey"/)
  assert.match(js, /data-act="setupConnect"/)
  assert.match(js, /data-act="setupProject"/)
})

test('round 2 fix 1: a paused review pass shows "Review pass paused · item N of M · Resume" in the header and left rail', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  assert.match(js, /const pausedWalk = \(\) => S\.state\?\.pausedWalkthrough \|\| null/)
  // Header (stage): "Review pass paused · item 1 of 7 · Resume".
  assert.match(js, /<span class="eyebrow">Review pass paused<\/span><b>item \$\{Number\(pw\.cursor\) \+ 1\} of \$\{Number\(pw\.total\) \|\| 1\}<\/b>/)
  assert.match(js, /data-act="sugg" data-v="Resume review pass">Resume<\/button>/)
  // Left rail (desk): the home Resume row.
  assert.match(js, /<span class="k">Review pass paused<\/span><span class="t">Resume review pass · item \$\{Number\(pausedWalk\(\)\.cursor\) \+ 1\} of \$\{Number\(pausedWalk\(\)\.total\) \|\| 1\}<\/span>/)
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
  // Breadcrumb: the project/product name shows once when they share a name.
  assert.match(js, /const showProduct = Boolean\(product && project && String\(product\)\.toLowerCase\(\) !== String\(project\)\.toLowerCase\(\)\)/)
  assert.match(js, /\$\{showProduct \? `<span class="prod">\/<\/span>/)
})

test('round 4: Run buttons are direct actions, every ritual header has Exit, breadcrumbs are clickable buttons', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  // Run buttons call the ritual path directly (data-act="ritual"), never chat text.
  assert.equal((js.match(/data-act="ritual" data-v="\$\{esc\(r\.id\)\}" aria-label="Run \$\{esc\(r\.title\)\}">Run<\/button>/g) || []).length, 2, 'Run buttons in the ritual list and the learned-rituals list')
  assert.equal(js.includes('Start the ${esc(r.title)} ritual'), false, 'no "Start the X ritual" chat text from Run buttons')
  assert.match(js, /data-act="ritual" data-v="queue-walkthrough" style="margin-top:4px">Start a pass<\/button>/)
  // Direct actions: ACT.ritual / ACT.exitRitual / ACT.home, sent with a `direct` body field.
  assert.match(js, /ritual: \(id\) => \{\n    const r = \(S\.cfg\?\.rituals \|\| \[\]\)\.find\(\(x\) => x\.id === id\)\n    const title = r\?\.title \|\| id\n    return sendTurn\(`Started: \$\{title\}`, \{\n      modality: 'card',\n      via: 'click',\n      direct: \{ type: 'start_ritual', ritualId: id, \.\.\.\(id === 'queue-walkthrough' \? \{ start: true \} : \{\}\) \},\n    \}\)/)
  assert.match(js, /exitRitual: \(\) => \{\n    const title = S\.state\?\.ritual\?\.title \|\| \(pausedWalk\(\) \? 'Review pass' : null\)\n    return sendTurn\(title \? `Exit: \$\{title\}` : 'Exit', \{ modality: 'card', via: 'click', direct: \{ type: 'exit_ritual' \} \}\)/)
  assert.match(js, /home: \(\) => \{\n    if \(S\.state\?\.ritual\) return ACT\.exitRitual\(\)/)
  assert.match(js, /const rid = ritualStartForChip\(v\)\n    if \(rid\) return ACT\.ritual\(rid\)/, 'a ritual chip starts the ritual directly')
  assert.match(js, /stream: true, \.\.\.\(direct \? \{ direct \} : \{\}\) \}\)/, 'the turn request carries the direct action')
  // Exit button on every ritual header (review pass, running ritual, completed ritual).
  assert.match(js, /<b>\$\{esc\(passHeader\(\{ \.\.\.w, completed \}\)\)\}<\/b><button class="btn ghost exit" data-act="exitRitual" aria-label="Exit the review pass">Exit<\/button>/)
  assert.equal((js.match(/<button class="btn ghost exit" data-act="exitRitual" aria-label="Exit \$\{esc\(ritual\.title\)\}">Exit<\/button>/g) || []).length, 2, 'Exit on the running and completed ritual headers')
  // Esc with nothing pending exits the active ritual.
  assert.match(js, /if \(!S\.state\?\.pendingConfirmation && S\.state\?\.ritual\) \{\n      e\.preventDefault\(\)\n      ACT\.exitRitual\(\)/)
  // Home shows the Resume row.
  assert.match(js, /<span class="k">Review pass paused<\/span><span class="t">Resume review pass · item \$\{Number\(pausedWalk\(\)\.cursor\) \+ 1\} of \$\{Number\(pausedWalk\(\)\.total\) \|\| 1\}<\/span>/)
  assert.match(js, /Resume \$\{esc\(pausedRitual\(\)\.title\)\} · step \$\{Number\(pausedRitual\(\)\.step\) \|\| 1\} of \$\{Number\(pausedRitual\(\)\.total\) \|\| 1\}/)
  // Clickable breadcrumbs: Calvin → home, product → product view, item → the item; all buttons.
  assert.match(js, /<button class="brand" data-act="home" aria-label="Calvin — home"><span class="bdot/)
  assert.match(js, /<button class="prod" data-act="sugg" data-v="Switch to \$\{esc\(product\)\}" aria-label="Open the \$\{esc\(product\)\} view">/)
  assert.match(js, /<button class="crumb-item" data-act="sugg" data-v="Tell me about \$\{esc\(focus\)\}" aria-label="Open \$\{esc\(focus\)\}">/)
})
