#!/usr/bin/env node
/**
 * Boundary lint for the Nx workspace (zero dependencies).
 *
 * Enforces the dependency direction from the monorepo architecture spec:
 *   apps/*            → may import any lib and their own files; never another app
 *   libs/ui           → browser-only code; no node:* / electron imports
 *   libs/domain       → pure logic (no DOM, no Electron, no node:fs/http); may import libs/infrastructure
 *   libs/infrastructure → owns I/O; may not import libs/domain, libs/ui or apps
 *   services/voice    → Python; talks to the orchestrator over HTTP only
 *
 * Usage: node tools/check-boundaries.mjs   (also `pnpm lint:boundaries`)
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const SCAN_DIRS = ['apps/calvin/src', 'apps/calvin-harness/src', 'apps/desktop', 'libs/domain/src', 'libs/infrastructure', 'libs/ui/public']
const SKIP_DIR_NAMES = new Set(['node_modules', 'dist', 'tests', '.venv', '__pycache__', '.nx'])

function walk(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (SKIP_DIR_NAMES.has(name)) continue
    const full = path.join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walk(full, out)
    else if (/\.(mjs|js|cjs)$/.test(name)) out.push(full)
  }
  return out
}

function importsOf(source) {
  const specifiers = []
  const re = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s*['"]([^'"]+)['"]/g
  let m
  while ((m = re.exec(source))) specifiers.push(m[1] || m[2] || m[3])
  return specifiers
}

function areaOf(rel) {
  if (rel.startsWith('apps/calvin-harness/')) return 'app:calvin-harness'
  if (rel.startsWith('apps/calvin/')) return 'app:calvin'
  if (rel.startsWith('apps/desktop/')) return 'app:desktop'
  if (rel.startsWith('libs/domain/')) return 'lib:domain'
  if (rel.startsWith('libs/infrastructure/')) return 'lib:infrastructure'
  if (rel.startsWith('libs/ui/')) return 'lib:ui'
  return 'other'
}

const NODE_IO = /^node:(fs|http|https|net|child_process|os|crypto|path|url)$/
const violations = []
let files = 0
let imports = 0

for (const dir of SCAN_DIRS) {
  for (const file of walk(path.join(ROOT, dir))) {
    files++
    const rel = path.relative(ROOT, file).split(path.sep).join('/')
    const from = areaOf(rel)
    const source = readFileSync(file, 'utf8')
    for (const spec of importsOf(source)) {
      imports++
      let target = null
      if (spec.startsWith('.')) {
        const resolved = path.resolve(path.dirname(file), spec)
        target = path.relative(ROOT, resolved).split(path.sep).join('/')
      } else if (spec.startsWith('/')) {
        // browser absolute URL (served from libs/ui/public or app public)
        continue
      }
      const targetArea = target ? areaOf(target) : null
      const bad = (msg) => violations.push(`${rel}: ${msg} (imports "${spec}")`)

      if (from.startsWith('app:') && targetArea?.startsWith('app:') && targetArea !== from) {
        bad(`app may not import another app (${targetArea})`)
      }
      if (from.startsWith('lib:') && targetArea?.startsWith('app:')) {
        bad(`library may not import an app (${targetArea})`)
      }
      if (from === 'lib:infrastructure' && (targetArea === 'lib:domain' || targetArea === 'lib:ui')) {
        bad(`infrastructure may not import ${targetArea}`)
      }
      if (from === 'lib:domain') {
        if (targetArea === 'lib:ui') bad('domain may not import libs/ui')
        if (spec === 'electron' || NODE_IO.test(spec)) bad('domain must stay pure (no Electron or node I/O modules)')
      }
      if (from === 'lib:ui' && (spec === 'electron' || spec.startsWith('node:'))) {
        bad('UI must stay browser-only (no Electron or node:* imports)')
      }
    }
  }
}

if (violations.length) {
  console.error(`Boundary lint failed — ${violations.length} violation(s):`)
  for (const v of violations) console.error(`  ✗ ${v}`)
  process.exit(1)
}
console.log(`Boundary lint passed — ${files} files, ${imports} imports, 0 violations.`)
