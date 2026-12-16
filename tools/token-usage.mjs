#!/usr/bin/env node
/**
 * Token usage from the Claude Code session transcript.
 *
 * Claude Code writes every assistant message (with its `usage` block) to
 * ~/.claude/projects/<project-slug>/<session>.jsonl. This script sums those
 * blocks for a time window, so a task's token usage can be noted on its
 * CodePlans work item when the task is logged.
 *
 * Usage:
 *   node scripts/token-usage.mjs                         # whole current session
 *   node scripts/token-usage.mjs --since 2026-12-15T19:46:00Z
 *   node scripts/token-usage.mjs --since 19:46           # today, local time
 *   node scripts/token-usage.mjs --since ... --until ...
 *   node scripts/token-usage.mjs --session <id-or-file>
 *   node scripts/token-usage.mjs --json
 *
 * Notes:
 *   - "cache write" = cache_creation_input_tokens, "cache read" = cache_read_input_tokens.
 *   - "fresh input" = input_tokens (uncached prompt tokens).
 *   - "total" = fresh input + cache write + cache read + output. Cache reads are
 *     much cheaper than fresh input, so read the breakdown, not just the total.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const args = process.argv.slice(2)
function argValue(name) {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
const JSON_OUT = args.includes('--json')

const PROJECT_SLUG = process.env.CLAUDE_PROJECT_SLUG || '-Users-sylonzero-Code-fireworks-buildathon'
const PROJECT_DIR = path.join(os.homedir(), '.claude', 'projects', PROJECT_SLUG)

function findSessionFile() {
  const sessionArg = argValue('--session')
  if (sessionArg) {
    if (sessionArg.endsWith('.jsonl')) return sessionArg
    return path.join(PROJECT_DIR, `${sessionArg}.jsonl`)
  }
  // newest .jsonl in the project dir
  const files = readdirSync(PROJECT_DIR)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({ f, m: statSync(path.join(PROJECT_DIR, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m)
  if (!files.length) throw new Error(`No session transcripts in ${PROJECT_DIR}`)
  return path.join(PROJECT_DIR, files[0].f)
}

/** Accept full ISO timestamps or HH:MM (today, local time). */
function parseTime(value) {
  if (!value) return null
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(value)) {
    const [h, m, s = '0'] = value.split(':')
    const d = new Date()
    d.setHours(Number(h), Number(m), Number(s), 0)
    return d.getTime()
  }
  const t = Date.parse(value)
  if (Number.isNaN(t)) throw new Error(`Could not parse time: ${value}`)
  return t
}

const since = parseTime(argValue('--since'))
const until = parseTime(argValue('--until'))
const file = findSessionFile()

const totals = { messages: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }
let first = null
let last = null

for (const line of readFileSync(file, 'utf8').split('\n')) {
  if (!line.trim()) continue
  let entry
  try {
    entry = JSON.parse(line)
  } catch {
    continue
  }
  if (entry.type !== 'assistant') continue
  const usage = entry.message?.usage
  if (!usage) continue
  const ts = entry.timestamp ? Date.parse(entry.timestamp) : null
  if (ts == null) continue
  if (since != null && ts < since) continue
  if (until != null && ts > until) continue
  totals.messages++
  totals.input += usage.input_tokens || 0
  totals.cacheWrite += usage.cache_creation_input_tokens || 0
  totals.cacheRead += usage.cache_read_input_tokens || 0
  totals.output += usage.output_tokens || 0
  if (first == null || ts < first) first = ts
  if (last == null || ts > last) last = ts
}

const total = totals.input + totals.cacheWrite + totals.cacheRead + totals.output
const fmt = (n) => n.toLocaleString('en-US')
const report = {
  file,
  window: { since: since != null ? new Date(since).toISOString() : null, until: until != null ? new Date(until).toISOString() : null },
  firstMessage: first != null ? new Date(first).toISOString() : null,
  lastMessage: last != null ? new Date(last).toISOString() : null,
  assistantMessages: totals.messages,
  tokens: { freshInput: totals.input, cacheWrite: totals.cacheWrite, cacheRead: totals.cacheRead, output: totals.output, total },
  oneLine: `${fmt(totals.input)} fresh input · ${fmt(totals.cacheWrite)} cache write · ${fmt(totals.cacheRead)} cache read · ${fmt(totals.output)} output · ${fmt(total)} total (${totals.messages} assistant messages)`,
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`Session: ${path.basename(file)}`)
  if (since != null || until != null) {
    console.log(`Window:  ${since != null ? new Date(since).toISOString() : 'start'} → ${until != null ? new Date(until).toISOString() : 'now'}`)
    if (first != null) console.log(`Messages: ${new Date(first).toISOString()} → ${new Date(last).toISOString()}`)
  }
  console.log(`Tokens:  ${report.oneLine}`)
}
