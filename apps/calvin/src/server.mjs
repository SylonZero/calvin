#!/usr/bin/env node
/**
 * Calvin — main product app HTTP server entry.
 *
 * Serves the shared UI (libs/ui/public + this app's index.html) and the shared
 * orchestrator API on PORT (default 4177). Real configuration only: no demo
 * keys and no demo-user picker. Account settings, inference provider and voice
 * settings are layered on by the follow-up plans.
 *
 * Config (env):
 *   PORT                  default 4177
 *   CODEPLANS_MCP_URL     default http://localhost:4123/api/mcp/voice/mcp (voice toolset)
 *   CODEPLANS_API_KEY     API key for the configured account (desktop passes it)
 *   CODEPLANS_USER_NAME / CODEPLANS_USER_EMAIL
 *   CALVIN_SETTINGS_FILE  settings file (desktop passes config.json); in-memory when unset
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAppServer } from '../../../libs/infrastructure/server/http-server.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'
import { createForeman } from '../../../libs/domain/src/foreman.mjs'
import { lensLabel } from '../../../libs/domain/src/skills/my-work.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(APP_ROOT, '..', '..')
const PORT = Number(process.env.PORT || 4177)

/**
 * Local, uncommitted settings: a `.env.local` at the repo root (gitignored)
 * with KEY=VALUE lines. Existing environment variables win, so the shell can
 * always override a flag for one run. Missing file is fine.
 */
function loadEnvLocal(file, env = process.env) {
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    if (key && env[key] === undefined) env[key] = value
  }
}
loadEnvLocal(path.join(REPO_ROOT, '.env.local'))

const app = createAppServer({
  appId: 'calvin',
  appName: 'Calvin',
  publicDirs: [path.join(APP_ROOT, 'public'), path.join(REPO_ROOT, 'libs', 'ui', 'public')],
  demoKeysFile: null,
  settingsFile: process.env.CALVIN_SETTINGS_FILE || null,
  ritualsDir: path.join(REPO_ROOT, 'rituals'),
  Orchestrator,
  createForeman,
  sectionLabel: lensLabel,
})

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  app.server.listen(PORT, () => {
    console.log(`Calvin → http://localhost:${PORT}`)
    console.log(`CodePlans MCP: ${app.config.mcpUrl}`)
  })
}

export { app }
