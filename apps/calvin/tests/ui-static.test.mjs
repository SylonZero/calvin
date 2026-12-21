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

test('review item 9: first run keeps the in-conversation setup card (spec registry first + connect inputs); no auto wizard modal', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  const settings = read('libs/ui/public/settings.js')
  assert.equal(/maybeAutoWizard\(\)/.test(js), false, 'the first run does not call maybeAutoWizard')
  assert.match(settings, /async maybeAutoWizard\(\) \{\n      return false/)
  assert.match(js, /id="setupKey"/)
  assert.match(js, /data-act="setupConnect"/)
  // Step 1 is the spec registry; the old "Name your project" step is gone.
  assert.equal(/Name your project/.test(js), false, 'no New project step in the setup wizard')
  assert.equal(/id="setupProjectName"/.test(js), false)
  assert.equal(/id="setupRepoPath"/.test(js), false)
  const card = js.slice(js.indexOf('function setupCardHTML()'), js.indexOf('// ---------- render: thread ----------'))
  const reg = card.indexOf('Choose where your specs live')
  const who = card.indexOf('Choose who answers')
  const voice = card.indexOf('Voice (optional)')
  assert.ok(reg > 0 && who > reg && voice > who, 'wizard order: spec registry → who answers → voice')
  assert.match(card.slice(reg - 120, reg), /\$\{linked \? ICON\.check : '1'\}/, 'the spec registry is step 1')
  assert.match(card.slice(who - 120, who), /\$\{inf\?\.enabled \? ICON\.check : '2'\}/)
  assert.match(card.slice(voice - 120, voice), /\$\{c\.voice \? ICON\.check : '3'\}/)
})

test('round 2 fix 1: a paused review pass shows "Review pass paused · item N of M · Resume" in the header and left rail', () => {
  const js = UI_FILES['libs/ui/public/factory.js']
  assert.match(js, /const pausedWalk = \(\) => S\.state\?\.pausedWalkthrough \|\| null/)
  // Header (stage): "Review pass paused · item 1 of 7 · Resume".
  assert.match(js, /<span class="eyebrow">Review pass paused<\/span><b>item \$\{Number\(pw\.cursor\) \+ 1\} of \$\{Number\(pw\.total\) \|\| 1\}<\/b>/)
  assert.match(js, /data-act="sugg" data-v="Resume review pass">Resume<\/button>/)
  // Left rail (desk).
  assert.match(js, /<span class="k">Review pass paused<\/span><span class="t">item \$\{Number\(pausedWalk\(\)\.cursor\) \+ 1\} of \$\{Number\(pausedWalk\(\)\.total\) \|\| 1\}<\/span><span class="s">Resume<\/span>/)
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
  // Breadcrumb: Product is the only level — "Calvin / <Product> / <Item>"; a
  // local project name is never a parent crumb.
  assert.match(js, /const product = S\.state\?\.product\?\.name \|\| null\n  const focus = S\.state\?\.focus\?\.title \|\| null/)
  assert.equal(/showProduct/.test(js), false, 'no project-vs-product breadcrumb logic')
  assert.equal(/S\.desk\?\.projects\?\.active\?\.name \|\| product/.test(js), false, 'the breadcrumb never falls back to the local project name')
  assert.match(js, /<span class="prod">\/<\/span><button class="prod" data-act="goHome" aria-label="Product: \$\{esc\(product\)\} — go to the product home" aria-current="\$\{S\.view === 'home' \? 'page' : 'false'\}">\$\{esc\(product\)\}<\/button>/)
  assert.match(js, /\$\{focus \? '<span>\/<\/span>' : ''\}/)
  // In focus: no Project row; Context has no project switcher.
  assert.equal(/<dt>Project<\/dt>/.test(js), false, 'no Project row in the In focus panel')
  assert.equal(/Switch project/.test(js), false, 'no project switcher in the Context tab')
})

test('round 5 (flags): SHOW_INCOMPLETE_FEATURES hides To review, Start a pass and Look at this as', () => {
  const js = fs.readFileSync(path.join(HERE, '..', '..', '..', 'libs', 'ui', 'public', 'factory.js'), 'utf8')
  // The flag comes from /api/config and is off unless explicitly true.
  assert.match(js, /function showIncomplete\(\) \{\s*return S\.cfg\?\.flags\?\.showIncompleteFeatures === true/)
  // Left rail: the whole To review section (counts, paused row, Start a pass) is gated.
  assert.match(js, /\$\{showIncomplete\(\) \? `<div class="dsec"><div class="dsec-h"><span class="eyebrow">To review<\/span>/)
  assert.match(js, /\$\{showIncomplete\(\) \? '<div class="dsec"><div class="dsec-h"><span class="eyebrow">To review<\/span><\/div><p class="empty">Nothing yet\.<\/p><\/div>' : ''\}/)
  // Right panel: Look at this as (the lens chips) is gated the same way.
  assert.match(js, /if \(showIncomplete\(\)\) b \+= `<div class="psec"><span class="eyebrow">Look at this as<\/span>/)
  // Server: flag parsed from the env and exposed on /api/config.
  const server = fs.readFileSync(path.join(HERE, '..', '..', '..', 'libs', 'infrastructure', 'server', 'http-server.mjs'), 'utf8')
  assert.match(server, /showIncompleteFeatures: \['1', 'true', 'yes', 'on'\]\.includes\(String\(env\.SHOW_INCOMPLETE_FEATURES \|\| ''\)\.trim\(\)\.toLowerCase\(\)\)/)
  assert.match(server, /flags: FLAGS,/)
  // Header: the alert bell is icon-only (no "Offers" word next to it); the
  // Search button is hidden behind the same incomplete-features flag.
  assert.match(js, /<button class="tbtn" data-act="panel" data-v="offers" aria-label="Alerts\$\{nOff \? `, \$\{nOff\} open` : ''\}" title="Alerts">\$\{ICON\.bell\}\$\{nOff \? `<span class="count">\$\{nOff\}<\/span>` : ''\}<\/button>/)
  assert.equal(/<span class="lbl">Offers<\/span>/.test(js), false, 'the bell carries no visible text label')
  assert.match(js, /\$\{showIncomplete\(\) \? '<button class="tbtn" data-act="panel" data-v="history" aria-label="Search the past">' \+ ICON\.search/)
  // Side panel: a Skills tab carries the list that used to sit under "Start a
  // ritual" in Context; the History tab (and its ⌘K shortcut) is behind the flag.
  assert.match(js, /\$\{tab\('context', 'Context'\)\}\$\{tab\('skills', 'Skills'\)\}/)
  assert.match(js, /\$\{showIncomplete\(\) \? tab\('history', 'History'\) : ''\}/)
  assert.equal(/eyebrow">Start a ritual</.test(js), false, 'the Start a ritual section is gone from Context')
  assert.match(js, /\} else if \(p === 'skills'\) \{/)
  assert.match(js, /const skills = \(S\.cfg\?\.rituals \|\| \[\]\)/)
  assert.match(js, /if \(showIncomplete\(\)\) ACT\.panel\('history'\)/)
  assert.match(js, /if \(v === 'history' && !showIncomplete\(\)\) v = 'context'/)
  // Setup wizard (settings.js): step 1 is the user's name (for the greeting),
  // then the spec registry; the old project-name step is gone.
  const settingsJs = read('libs/ui/public/settings.js')
  assert.match(settingsJs, /const WIZARD_STEPS = \[\s*\{ id: 'name', title: 'What should Calvin call you\?' \},\s*\{ id: 'welcome', title: 'Spec registry' \},/)
  assert.equal(/wizProjectName|wizRepoPath|What are you building\?/.test(settingsJs), false, 'no project step in the setup wizard')
  assert.match(settingsJs, /id="wizUserName"/)
  assert.match(settingsJs, /api\('\/api\/settings\/user-name', \{ name: wizardName \}, 'PUT'\)/)
  // Header product crumb → product home; while a ritual is running it asks
  // "Leave this action?" first, then exits (direct stop_ritual) and shows the
  // product home in the centre with Context in the side panel.
  assert.match(js, /<button class="prod" data-act="goHome" aria-label="Product: \$\{esc\(product\)\} — go to the product home" aria-current=/)
  assert.match(js, /goHome: \(\) => \{\s*if \(actionInProgress\(\)\) \{\s*S\.exitTarget = 'home'\s*S\.exitConfirm = true/)
  assert.match(js, /exitHome: \(\) => \{\s*S\.exitConfirm = false\s*renderAll\(\)\s*sendTurn\('', \{ direct: 'stop_ritual', quiet: true \}\)/)
  assert.match(js, /if \(direct === 'stop_ritual'\) \{\s*S\.view = S\.exitTarget \|\| 'home'\s*S\.exitTarget = 'home'\s*S\.panel = 'context'/)
  assert.match(js, /if \(S\.view === 'home'\) \{\s*el\.innerHTML = homeHTML\(\)/)
  assert.match(js, /function homeHTML\(\) \{/)
  assert.match(js, /<h3 id="exitTitle">Exit \$\{esc\(r\?\.title \|\| 'the current action'\)\}\?<\/h3>/)
  assert.match(read('apps/calvin/public/index.html'), /<div id="exitConfirm" class="exit-confirm" hidden><\/div>/)
  // Product home: Morning check-in, Review pass and Release check are cards
  // (below the optional Paused row, before Waiting on you) and out of Skills;
  // the remaining Skills are sorted alphabetically.
  assert.match(js, /const HOME_RITUAL_IDS = \['morning-triage', 'queue-walkthrough', 'release-check'\]/)
  assert.match(js, /const homeRituals = \(\) => HOME_RITUAL_IDS\.map\(\(id\) => \(S\.cfg\?\.rituals \|\| \[\]\)\.find\(\(r\) => r\.id === id\)\)\.filter\(Boolean\)/)
  // My Desk is the startup view (all products); the product home is the
  // second crumb (one product). Both share the Paused row → ritual cards →
  // Waiting on you order, and the breadcrumb is Calvin / My Desk / Product / Item.
  assert.match(js, /const HOME_RITUAL_IDS = \['morning-triage', 'queue-walkthrough', 'release-check'\]/)
  assert.match(js, /const homeRituals = \(\) => HOME_RITUAL_IDS\.map\(\(id\) => \(S\.cfg\?\.rituals \|\| \[\]\)\.find\(\(r\) => r\.id === id\)\)\.filter\(Boolean\)/)
  const desk = js.slice(js.indexOf('function deskHomeHTML()'), js.indexOf('function homeHTML()'))
  const prod = js.slice(js.indexOf('function homeHTML()'), js.indexOf('function renderThread()'))
  for (const [name, src, marker] of [['My Desk', desk, 'Waiting on you · all products'], ['product home', prod, 'Waiting on you${product']]) {
    const a = src.indexOf('homePausedHTML(pausedWalk())')
    const b = src.indexOf('homeRitualCardsHTML()')
    const c = src.indexOf(marker)
    assert.ok(a > 0 && b > a && c > b, `${name} order: Paused → ritual cards → Waiting on you`)
  }
  assert.match(desk, /<span class="eyebrow">My Desk<\/span><h2>My Desk<\/h2>/)
  assert.match(desk, /home-digest/)
  assert.match(desk, /Waiting on you · all products/)
  assert.match(js, /<button class="ritual-card" data-act="sugg" data-v="Start the \$\{esc\(r\.title\)\} ritual"><span class="rc-t">/)
  assert.match(js, /\.filter\(\(r\) => !HOME_RITUAL_IDS\.includes\(r\.id\)\)\s*\.sort\(\(a, b\) => String\(a\.title \|\| ''\)\.localeCompare\(String\(b\.title \|\| ''\)\)\)/)
  // Breadcrumb: My Desk is always the first crumb; the product (selected by any
  // action) is the second; then the item.
  assert.match(js, /<button class="crumb-desk" data-act="goDesk" aria-label="My Desk — all products" aria-current="\$\{S\.view === 'desk' \? 'page' : 'false'\}">My Desk<\/button>/)
  assert.match(js, /goDesk: \(\) => \{\s*if \(actionInProgress\(\)\) \{\s*S\.exitTarget = 'desk'\s*S\.exitConfirm = true/)
  assert.match(js, /if \(S\.view === 'desk'\) \{\s*el\.innerHTML = deskHomeHTML\(\)/)
  // Startup lands on My Desk.
  assert.match(js, /S\.view = 'desk'\s*renderAll\(\)/)
  assert.match(js, /view: 'desk',/)
  // .env.local is read by the sidecar entry and is gitignored.
  const entry = fs.readFileSync(path.join(HERE, '..', 'src', 'server.mjs'), 'utf8')
  assert.match(entry, /loadEnvLocal\(path\.join\(REPO_ROOT, '\.env\.local'\)\)/)
  const gitignore = fs.readFileSync(path.join(HERE, '..', '..', '..', '.gitignore'), 'utf8')
  assert.match(gitignore, /^\.env\.local$/m)
})
